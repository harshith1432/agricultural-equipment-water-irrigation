/**
  ******************************************************************************
  * @file    app_ble.c
  * @brief   BlueNRG-MS stack bring-up for the AgriSpectra spectroscope.
  *          Exposes the "AgriSpectra_475" / ST BlueNRG Chat GATT service
  *          (Service d973f2e0, TX-notify d973f2e1, RX-write d973f2e2) that
  *          the mobile app already scans for. RX bytes are handed directly
  *          to Protocol_Parser_Feed(); TX notifications carry ACK/$SPEC
  *          frames produced by protocol_parser.c.
  ******************************************************************************
  */

#include "app_ble.h"
#include "bluenrg_gap.h"
#include "bluenrg_aci_const.h"
#include "hci.h"
#include "hci_le.h"
#include "hci_tl.h"
#include "hci_tl_interface.h"
#include "bluenrg_utils.h"
#include "bluenrg_gatt_server.h"
#include "bluenrg_gap_aci.h"
#include "bluenrg_gatt_aci.h"
#include "bluenrg_hal_aci.h"
#include "bluenrg_l2cap_aci.h"
#include "protocol_parser.h"
#include "ble_service.h"
#include "led_driver.h"
#include "main.h"
#include <string.h>

#define IDB04A1 0
#define IDB05A1 1

static volatile uint8_t  s_connected = FALSE;
static volatile uint8_t  s_setConnectable = TRUE;
static volatile uint16_t s_connectionHandle = 0;
static volatile uint8_t  s_notificationsEnabled = FALSE;
static volatile uint8_t  s_connParamUpdatePending = FALSE;
static volatile uint32_t s_connectedAtTick = 0;

/* Connection parameters the spectroscope asks the phone for once connected.
   iOS ignores the central-side "connection priority" API that Android uses,
   so on an iPhone the only way to get a faster link is for the peripheral to
   request it. These values follow Apple's Accessory Design Guidelines
   (interval min >= 15 ms, min + 15 ms <= max, latency <= 30,
   2 s <= supervision timeout <= 6 s, max * (latency + 1) * 3 < timeout),
   so iOS accepts them instead of silently keeping its 30 ms default.
   Android accepts them as well. */
#define CONN_PARAM_DELAY_MS        1500U  /* let iOS finish MTU exchange + discovery first */
#define CONN_INTERVAL_MIN          12U    /* 12 x 1.25 ms = 15 ms */
#define CONN_INTERVAL_MAX          24U    /* 24 x 1.25 ms = 30 ms */
#define CONN_SLAVE_LATENCY         0U
#define CONN_SUPERVISION_TIMEOUT   400U   /* 400 x 10 ms = 4 s */

/* How long APP_BLE_SendData keeps retrying while the BlueNRG TX queue is full.
   A $SPEC frame is sent as many 20-byte notifications back to back; at an
   iPhone's 30 ms connection interval the queue fills long before the frame
   is out, and every notification after that used to be dropped. */
#define NOTIFY_RETRY_TIMEOUT_MS    1000U

/* While APP_BLE_SendData is pushing a long frame it keeps the HCI event queue
   drained (see PumpHciEvents). Writes from the phone that arrive meanwhile are
   parked here and handed to the protocol parser from APP_BLE_Process, so the
   parser is never re-entered from inside a send. */
#define RX_PENDING_MAX             256U
static uint8_t           s_rxPending[RX_PENDING_MAX];
static volatile uint16_t s_rxPendingLen = 0;
static volatile uint8_t  s_inSend = FALSE;

static uint8_t  s_bnrgBoard = IDB05A1;
static uint16_t s_serviceHandle;
static uint16_t s_txCharHandle;
static uint16_t s_rxCharHandle;

static void MakeDiscoverable(void)
{
  /* "AgriSpectra_475" complete local name, matches BLE_DEVICE_NAME in main.h */
  const char localName[] = { AD_TYPE_COMPLETE_LOCAL_NAME, 'A','g','r','i','S','p','e','c','t','r','a','_','4','7','5' };

  /* Put the 128-bit chat service UUID in the scan response. It does not fit
     in the advertising packet next to the name (31-byte limit). iPhones never
     see the board's MAC address (02:80:E1:...), so this UUID is how the app
     recognises the spectroscope on iOS, and it lets iOS find it with a
     service-filtered scan. */
  const uint8_t scanResp[18] = {
    17, AD_TYPE_128_BIT_SERV_UUID_CMPLT_LIST,
    0x66,0x9a,0x0c,0x20,0x00,0x08,0x96,0x9e,0xe2,0x11,0x9e,0xb1,0xe0,0xf2,0x73,0xd9
  };
  hci_le_set_scan_resp_data(sizeof(scanResp), scanResp);

  tBleStatus r = aci_gap_set_discoverable(ADV_DATA_TYPE, ADV_INTERV_MIN, ADV_INTERV_MAX, PUBLIC_ADDR,
                            NO_WHITE_LIST_USE, sizeof(localName), localName, 0, NULL, 0, 0);
  VCP_Printf("[APP_BLE] set_discoverable ret=0x%02X\r\n", r);
}

static tBleStatus AddChatService(void)
{
  tBleStatus ret;

  /* D973F2E0 / E1 / E2 - B19E-11E2-9E96-0800200C9A66 (ST BlueNRG Chat profile) */
  const uint8_t serviceUuid[16] = {0x66,0x9a,0x0c,0x20,0x00,0x08,0x96,0x9e,0xe2,0x11,0x9e,0xb1,0xe0,0xf2,0x73,0xd9};
  const uint8_t txUuid[16]      = {0x66,0x9a,0x0c,0x20,0x00,0x08,0x96,0x9e,0xe2,0x11,0x9e,0xb1,0xe1,0xf2,0x73,0xd9};
  const uint8_t rxUuid[16]      = {0x66,0x9a,0x0c,0x20,0x00,0x08,0x96,0x9e,0xe2,0x11,0x9e,0xb1,0xe2,0xf2,0x73,0xd9};

  ret = aci_gatt_add_serv(UUID_TYPE_128, serviceUuid, PRIMARY_SERVICE, 7, &s_serviceHandle);
  if (ret != BLE_STATUS_SUCCESS) return ret;

  ret = aci_gatt_add_char(s_serviceHandle, UUID_TYPE_128, txUuid, BLE_MAX_PAYLOAD_LEN,
                           CHAR_PROP_NOTIFY, ATTR_PERMISSION_NONE, 0, 16, 1, &s_txCharHandle);
  if (ret != BLE_STATUS_SUCCESS) return ret;

  ret = aci_gatt_add_char(s_serviceHandle, UUID_TYPE_128, rxUuid, BLE_MAX_PAYLOAD_LEN,
                           CHAR_PROP_WRITE | CHAR_PROP_WRITE_WITHOUT_RESP, ATTR_PERMISSION_NONE,
                           GATT_NOTIFY_ATTRIBUTE_WRITE, 16, 1, &s_rxCharHandle);
  return ret;
}

static void HandleAttributeModified(uint16_t handle, uint8_t dataLength, uint8_t *attData)
{
  if (handle == s_rxCharHandle + 1) {
    if (s_inSend) {
      uint16_t room = RX_PENDING_MAX - s_rxPendingLen;
      uint16_t n = (dataLength < room) ? dataLength : room;
      memcpy(&s_rxPending[s_rxPendingLen], attData, n);
      s_rxPendingLen += n;
    } else {
      Protocol_Parser_Feed(attData, dataLength);
    }
  } else if (handle == s_txCharHandle + 2) {
    s_notificationsEnabled = (attData[0] == 0x01);
  }
}

static void HandleDisconnection(void)
{
  s_connected = FALSE;
  s_notificationsEnabled = FALSE;
  s_connParamUpdatePending = FALSE;
  s_setConnectable = TRUE;
  LED_Status_SetBleActive(false);
}

static void HandleConnectionComplete(uint16_t handle)
{
  s_connected = TRUE;
  s_connectionHandle = handle;
  s_connectedAtTick = HAL_GetTick();
  s_connParamUpdatePending = TRUE;
  LED_Status_SetBleActive(true);
}

void user_notify(void *pData)
{
  hci_uart_pckt *hciPckt = pData;
  hci_event_pckt *eventPckt = (hci_event_pckt *)hciPckt->data;

  if (hciPckt->type != HCI_EVENT_PKT) return;

  switch (eventPckt->evt) {
    case EVT_DISCONN_COMPLETE:
      HandleDisconnection();
      break;

    case EVT_LE_META_EVENT: {
      evt_le_meta_event *evt = (void *)eventPckt->data;
      if (evt->subevent == EVT_LE_CONN_COMPLETE) {
        evt_le_connection_complete *cc = (void *)evt->data;
        HandleConnectionComplete(cc->handle);
      }
      break;
    }

    case EVT_VENDOR: {
      evt_blue_aci *blueEvt = (void *)eventPckt->data;
      if (blueEvt->ecode == EVT_BLUE_GATT_ATTRIBUTE_MODIFIED) {
        if (s_bnrgBoard == IDB05A1) {
          evt_gatt_attr_modified_IDB05A1 *evt = (evt_gatt_attr_modified_IDB05A1 *)blueEvt->data;
          HandleAttributeModified(evt->attr_handle, evt->data_length, evt->att_data);
        } else {
          evt_gatt_attr_modified_IDB04A1 *evt = (evt_gatt_attr_modified_IDB04A1 *)blueEvt->data;
          HandleAttributeModified(evt->attr_handle, evt->data_length, evt->att_data);
        }
      }
      break;
    }
  }
}

void APP_BLE_Init(void)
{
  uint8_t bdaddr[6] = {0xaa, 0x00, 0x00, 0xE1, 0x80, 0x02}; /* -> 02:80:E1:00:00:AA, matched by the mobile app's discovery heuristics */
  uint16_t serviceHandle, devNameCharHandle, appearanceCharHandle;
  uint8_t hwVersion;
  uint16_t fwVersion;

  hci_init(user_notify, NULL);
  VCP_Print("[APP_BLE] hci_init done\r\n");

  getBlueNRGVersion(&hwVersion, &fwVersion);
  VCP_Printf("[APP_BLE] getBlueNRGVersion hw=0x%02X fw=0x%04X\r\n", hwVersion, fwVersion);

  hci_reset();
  HAL_Delay(100);
  VCP_Print("[APP_BLE] hci_reset done\r\n");

  s_bnrgBoard = (hwVersion > 0x30) ? IDB05A1 : IDB04A1;

  {
    tBleStatus r;
    r = aci_hal_write_config_data(CONFIG_DATA_PUBADDR_OFFSET, CONFIG_DATA_PUBADDR_LEN, bdaddr);
    VCP_Printf("[APP_BLE] write_config_data ret=0x%02X\r\n", r);

    r = aci_gatt_init();
    VCP_Printf("[APP_BLE] gatt_init ret=0x%02X\r\n", r);

    if (s_bnrgBoard == IDB05A1) {
      r = aci_gap_init_IDB05A1(GAP_PERIPHERAL_ROLE_IDB05A1, 0, 0x10, &serviceHandle, &devNameCharHandle, &appearanceCharHandle);
    } else {
      r = aci_gap_init_IDB04A1(GAP_PERIPHERAL_ROLE_IDB04A1, &serviceHandle, &devNameCharHandle, &appearanceCharHandle);
    }
    VCP_Printf("[APP_BLE] gap_init board=%d ret=0x%02X\r\n", s_bnrgBoard, r);

    r = aci_gatt_update_char_value(serviceHandle, devNameCharHandle, 0, strlen(BLE_DEVICE_NAME), (uint8_t *)BLE_DEVICE_NAME);
    VCP_Printf("[APP_BLE] set_dev_name ret=0x%02X\r\n", r);

    r = AddChatService();
    VCP_Printf("[APP_BLE] AddChatService ret=0x%02X svc=0x%04X tx=0x%04X rx=0x%04X\r\n", r, s_serviceHandle, s_txCharHandle, s_rxCharHandle);
  }

  aci_hal_set_tx_power_level(1, 4);

  s_setConnectable = TRUE;
}

/* Keep the BlueNRG HCI transport alive during long notification bursts.
   The HCI layer has only 5 receive buffers and reads the chip from a
   rising-edge interrupt. Each notification makes the chip queue events
   (TX-pool-available, completed packets); if nobody processes them the
   buffers run out, the interrupt handler gives up with the IRQ line still
   high, no new edge ever comes, and every following ACI command times out
   with 0xFF (seen on the second scan to an iPhone: "notify failed ret=0xFF").
   So: process queued events, then read anything the chip is still holding. */
static void PumpHciEvents(void)
{
  hci_user_evt_proc();

  HAL_NVIC_DisableIRQ(HCI_TL_SPI_EXTI_IRQn);
  if (HAL_GPIO_ReadPin(HCI_TL_SPI_EXTI_PORT, HCI_TL_SPI_EXTI_PIN) == GPIO_PIN_SET) {
    hci_tl_lowlevel_isr();
  }
  HAL_NVIC_EnableIRQ(HCI_TL_SPI_EXTI_IRQn);
}

static void FlushPendingRx(void)
{
  if (s_inSend || s_rxPendingLen == 0) return;
  uint8_t local[RX_PENDING_MAX];
  uint16_t n = s_rxPendingLen;
  memcpy(local, s_rxPending, n);
  s_rxPendingLen = 0;
  Protocol_Parser_Feed(local, n);
}

void APP_BLE_Process(void)
{
  if (s_setConnectable) {
    MakeDiscoverable();
    s_setConnectable = FALSE;
  }

  if (s_connected && s_connParamUpdatePending &&
      (HAL_GetTick() - s_connectedAtTick) >= CONN_PARAM_DELAY_MS) {
    s_connParamUpdatePending = FALSE;
    tBleStatus r = aci_l2cap_connection_parameter_update_request(s_connectionHandle,
                      CONN_INTERVAL_MIN, CONN_INTERVAL_MAX,
                      CONN_SLAVE_LATENCY, CONN_SUPERVISION_TIMEOUT);
    VCP_Printf("[APP_BLE] conn_param_update_req ret=0x%02X\r\n", r);
  }

  PumpHciEvents();
  FlushPendingRx();
}

bool APP_BLE_IsConnected(void)
{
  return s_connected != FALSE;
}

bool APP_BLE_SendData(const uint8_t *data, uint16_t len)
{
  if (!s_connected || !s_notificationsEnabled || len == 0) {
    return false;
  }

  /* Retry while the BlueNRG TX buffer is full instead of dropping the chunk
     (pattern from the aci_gatt_update_char_value docs). The controller drains
     the queue on its own each connection event, so no event pumping is
     needed here - and pumping would re-enter the protocol parser. */
  uint8_t wasInSend = s_inSend;
  s_inSend = TRUE;
  uint32_t start = HAL_GetTick();
  tBleStatus r;
  do {
    PumpHciEvents();  /* free HCI buffers so this command's reply can be read */
    if (!s_connected) { r = BLE_STATUS_ERROR; break; }
    r = aci_gatt_update_char_value(s_serviceHandle, s_txCharHandle, 0, len, (uint8_t *)data);
    if (r != BLE_STATUS_INSUFFICIENT_RESOURCES) break;
    HAL_Delay(2);
  } while ((HAL_GetTick() - start) < NOTIFY_RETRY_TIMEOUT_MS);
  s_inSend = wasInSend;

  if (r != BLE_STATUS_SUCCESS) {
    VCP_Printf("[APP_BLE] notify failed ret=0x%02X\r\n", r);
  }
  return r == BLE_STATUS_SUCCESS;
}
