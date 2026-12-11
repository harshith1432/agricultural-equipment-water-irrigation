#include "lora_radio.h"
#include "lora_protocol.h"
#include <SPI.h>

// TTGO LoRa32 V2.1 board variant pins (verified from ttgo-lora32-v21new/pins_arduino.h):
// LORA_SCK = 5, LORA_MISO = 19, LORA_MOSI = 27, LORA_CS = 18,
// LORA_RST = 23, LORA_IRQ (DIO0) = 26, LORA_D1 (DIO1) = 33
#ifndef LORA_CS
  #define LORA_CS 18
#endif
#ifndef LORA_IRQ
  #define LORA_IRQ 26
#endif
#ifndef LORA_RST
  #define LORA_RST 23
#endif
#ifndef LORA_D1
  #define LORA_D1 33
#endif
#ifndef LORA_SCK
  #define LORA_SCK 5
#endif
#ifndef LORA_MISO
  #define LORA_MISO 19
#endif
#ifndef LORA_MOSI
  #define LORA_MOSI 27
#endif

SX1276 radio = new Module(LORA_CS, LORA_IRQ, LORA_RST, LORA_D1);
static bool radioRxActive = false;

bool loraRadioInit() {
  static bool spiStarted = false;
  Serial.println("[LORA] Initializing SX1276...");

  if (!spiStarted) {
    SPI.begin(LORA_SCK, LORA_MISO, LORA_MOSI, LORA_CS);
    spiStarted = true;
  }

  // RadioLib SX1276::begin expects carrier frequency in MHz and bandwidth in kHz.
  const float freqMHz = (float)(LORA_FREQUENCY / 1E6);
  const float bwKHz   = (float)(LORA_BANDWIDTH / 1E3);

  int state = radio.begin(freqMHz, bwKHz, LORA_SPREADING_FACTOR,
                          LORA_CODING_RATE, LORA_SYNC_WORD, LORA_TX_POWER,
                          LORA_PREAMBLE_LEN);

  if (state != RADIOLIB_ERR_NONE) {
    Serial.printf("[LORA] Radio begin failed: %d\n", state);
    return false;
  }

  radio.setCRC(true);
  // Semtech SX1276 +20 dBm PA_BOOST requires OCP >= 140 mA (RadioLib defaults to 60 mA).
  radio.setCurrentLimit(200);
  // Enable LDRO at SF10/125kHz so long mesh packets resist XO/PA thermal frequency drift.
  radio.forceLDRO(true);
  radioRxActive = false;

  Serial.printf("[LORA] Initialized: %.1f MHz, SF%d, BW%.0f kHz, CR 4/%d, Sync 0x%02X (CS=%d IRQ=%d RST=%d D1=%d)\n",
                freqMHz, LORA_SPREADING_FACTOR, bwKHz,
                LORA_CODING_RATE, LORA_SYNC_WORD,
                LORA_CS, LORA_IRQ, LORA_RST, LORA_D1);
  return true;
}

bool loraRadioSend(const String& payload) {
  if (payload.length() > LORA_MAX_PACKET_SIZE) {
    Serial.printf("[LORA] Packet too large: %u > %d\n", (unsigned)payload.length(), LORA_MAX_PACKET_SIZE);
    return false;
  }

  // Light listen-before-talk (CAD) avoids colliding with ongoing LoRa transmissions.
  for (int attempt = 0; attempt < 2; ++attempt) {
    if (radio.scanChannel() != RADIOLIB_PREAMBLE_DETECTED) break;
    radioRxActive = (radio.startReceive() == RADIOLIB_ERR_NONE);
    delay((unsigned long)random(180, 480));
  }

  radioRxActive = false;
  int state = radio.transmit(reinterpret_cast<uint8_t*>(const_cast<char*>(payload.c_str())), payload.length());
  radioRxActive = (radio.startReceive() == RADIOLIB_ERR_NONE);

  if (state == RADIOLIB_ERR_NONE) {
    Serial.printf("[LORA] TX OK: %u bytes\n", (unsigned)payload.length());
    return true;
  } else {
    Serial.printf("[LORA] TX failed: %d\n", state);
    return false;
  }
}

bool loraRadioReceive(String& payload, unsigned long timeoutMs) {
  int state = RADIOLIB_ERR_NONE;
  if (!radioRxActive) {
    state = radio.startReceive();
    if (state != RADIOLIB_ERR_NONE) return false;
    radioRxActive = true;
  }
  static unsigned long lastSpiPollMs = 0;
  unsigned long startMs = millis();
  do {
    // Check DIO0 hardware IRQ before hitting SPI so continuous 5ms polling does not inject RFI during RX.
    bool irqHigh = (digitalRead(LORA_IRQ) == HIGH);
    bool fallbackPoll = (millis() - lastSpiPollMs >= 250UL);
    if (irqHigh || fallbackPoll) {
      lastSpiPollMs = millis();
      if (radio.getIRQFlags() & RADIOLIB_SX127X_CLEAR_IRQ_FLAG_RX_DONE) {
        String rxStr;
        state = radio.readData(rxStr);
        radioRxActive = (radio.startReceive() == RADIOLIB_ERR_NONE);
        if (state == RADIOLIB_ERR_NONE) {
          payload = rxStr;
          Serial.printf("[LORA] RX OK: %u bytes, RSSI: %.1f dBm, SNR: %.1f dB\n",
                        (unsigned)payload.length(), radio.getRSSI(), radio.getSNR());
          return true;
        }
        if (state == RADIOLIB_ERR_CRC_MISMATCH) {
          Serial.printf("[LORA] CRC mismatch: len=%u RSSI=%.1f SNR=%.1f data='%s'\n",
                        (unsigned)rxStr.length(), radio.getRSSI(), radio.getSNR(), rxStr.c_str());
        } else if (state != RADIOLIB_ERR_NONE) {
          Serial.printf("[LORA] RX error %d: len=%u RSSI=%.1f SNR=%.1f\n",
                        state, (unsigned)rxStr.length(), radio.getRSSI(), radio.getSNR());
        }
        return false;
      }
    }
    if (timeoutMs == 0) return false; // Non-blocking poll used by mesh main loops.
    delay(1);
  } while (millis() - startMs < timeoutMs);
  radioRxActive = (radio.startReceive() == RADIOLIB_ERR_NONE);
  return false;
}

void loraRadioSetModeReceive() {
  radioRxActive = (radio.startReceive() == RADIOLIB_ERR_NONE);
}

void loraRadioSetModeStandby() {
  radio.standby();
  radioRxActive = false;
}

void loraRadioSleep() {
  radio.sleep();
  radioRxActive = false;
}

void loraRadioWake() {
  radio.standby();
  loraRadioSetModeReceive();
}

int loraRadioGetRSSI() {
  return (int)radio.getRSSI();
}

float loraRadioGetSNR() {
  return radio.getSNR();
}

bool loraRadioIsReceiving() {
  return radioRxActive;
}
