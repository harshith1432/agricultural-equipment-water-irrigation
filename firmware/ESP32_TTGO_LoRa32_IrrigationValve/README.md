# AgriSpectra LoRa Mesh Irrigation Firmware

This project has two firmware targets for LILYGO TTGO LoRa32 V2.1:

- `ttgo-lora32-gateway`: the **central hub**. It connects to Wi-Fi and the existing Render WebSocket backend, listens to the LoRa network, controls its own valve, controls remote valves, and reports remote ACK/status messages to the backend.
- `ttgo-lora32-node`: a **remote mesh node**. It has no cloud/Wi-Fi connection, controls its own valve, and relays LoRa packets for nodes beyond direct gateway range. Remote nodes remain awake so they can relay.

## Flash a board

1. Install PlatformIO Core and make sure the `pio` command works in Command Prompt.
2. Connect only the board you are flashing and close serial monitors.
3. Run `INSTALL_GATEWAY.bat` once for the central hub. Run `INSTALL_LORA_NODE.bat` for each remote node.
4. The installer detects common CP210x/CH340 USB serial adapters, builds, erases flash, then uploads. If auto-detection fails, enter the COM port shown in Device Manager.
5. Full erase clears NVS settings. Reconfigure gateway Wi-Fi and keep the existing `secrets.h` values for your Render endpoint/enrollment.

See `README_MESH_INSTALL.md` for wiring changes, OLED fields, mesh limits and the recommended bench-test sequence. The original single-device documentation is retained as `README_SINGLE_DEVICE_REFERENCE.md`.

**Build status:** source changes are packaged, but this environment does not have PlatformIO installed, so the two targets have not been compiled here. Compile/flash on the Windows development PC and validate with the staged bench test before connecting live irrigation hardware.
