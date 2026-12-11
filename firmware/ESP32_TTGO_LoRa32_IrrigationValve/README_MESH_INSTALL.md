# AgriSpectra LoRa Mesh Firmware (Gateway + Nodes)

## Roles
- **Gateway** (`ttgo-lora32-gateway`): Wi-Fi + Render WebSocket + LoRa + its own valve outputs. It is both an irrigation controller and the cloud bridge.
- **LoRa node** (`ttgo-lora32-node`): no Wi-Fi/cloud connection. It controls its own valve and forwards packets for other LoRa nodes. Every node is configured as an always-awake relay-capable node.
- Mesh transport uses broadcast flooding, a hop TTL, and packet-ID duplicate suppression. This supports paths such as Gateway -> Node A -> Node B. It is not a distance guarantee: antenna placement, terrain, interference, frequency rules and link margin determine whether a hop works.

## Windows one-click installers
1. Install PlatformIO Core and make sure `pio` is on PATH.
2. Connect one TTGO LoRa32 V2.1 board by USB and close any serial monitor.
3. Run `INSTALL_GATEWAY.bat` for the one cloud-connected central hub, or `INSTALL_LORA_NODE.bat` for every remote board.
4. Enter the COM port shown in Windows Device Manager (for example `COM5`).
5. The script builds the selected firmware, erases the entire ESP32 flash, then uploads the new firmware.
6. Repeat the node installer for each additional remote board. Device IDs are generated from each chip's eFuse MAC and are unique per board.

**Warning:** full erase removes existing NVS settings as well as firmware. The gateway may need Wi-Fi provisioning again; remote nodes will re-register. Keep a copy of your `secrets.h` and verify its Render endpoint/enrollment settings before flashing.

## Displays
Gateway OLED shows Wi-Fi, cloud/WebSocket authentication, registered online nodes, its own valve, LoRa status, device ID and status line.
Remote OLED shows node ID, gateway reachability, strongest directly heard neighbour, neighbour count/RSSI, its own valve and registration state. Gateway reachability is inferred from the periodic gateway announcement; it does not prove that every application command has completed. The gateway's node count is based on registered node records and recent node messages.

## Important hardware wiring note
The original source assigned GPIO23 to the close relay, but the TTGO LoRa32 V2.1 SX1276 uses GPIO23 as LoRa RESET. The original node source also assigned GPIO35 to battery ADC, while the SX1276 uses GPIO35 as DIO1. This project changes the close-relay output to **GPIO32** and battery ADC to **GPIO34**. Move the wires accordingly and verify the exact board revision/pinout before connecting a relay. GPIO13 remains the open relay output. The code assumes a two-output latching valve driver, active-low, with 1.5-second pulses. Do not connect a valve coil directly to ESP32 GPIO pins; use a correctly rated driver/relay and suitable power supply.

## Mesh behaviour and limits
- All remote nodes stay awake. Deep sleep is disabled in the active loop because a sleeping relay would break downstream reachability. This increases power consumption; use a suitable continuous supply for relay nodes.
- Packets are flooded across the mesh with TTL and duplicate suppression. Keep the number of nodes and broadcast rate modest; LoRa is half-duplex and airtime is limited. This is a basic flood mesh, not a fully optimized routing protocol.
- The gateway's registry is capped at 64 nodes; each node tracks up to 16 direct neighbours.
- A node can display its nearest heard neighbour, but automatic parent selection and link-quality route optimization are not implemented.
- The firmware retains the existing Render WebSocket message names and command shape from the uploaded project. The backend itself was not included in the ZIP, so end-to-end backend compatibility must be tested against your live Render service.

## Bench test sequence
1. Flash gateway and confirm Wi-Fi + Render status on OLED/serial.
2. Flash one node; wait for `GW: YES` and `REG: YES`. Confirm the gateway's online-node count increments.
3. Place a second node near the first but outside reliable gateway range. Confirm it sees a neighbour and receives the gateway announcement through the first node.
4. Issue an ON command to the second node from the app. Verify the valve physically opens, the node OLED changes to OPEN, and the gateway/cloud receives the ACK/status.
5. Repeat OFF and test a power cycle.

Do not test with a live water supply until relay polarity, valve driver, default-safe state and failsafe behaviour have been verified with the valve disconnected.

## Build verification
The source archive was updated, but a PlatformIO build could not be executed in this environment because the PlatformIO CLI/toolchain is not installed. Run both installers/build commands on your Windows development PC and share the first compiler error if one occurs.
