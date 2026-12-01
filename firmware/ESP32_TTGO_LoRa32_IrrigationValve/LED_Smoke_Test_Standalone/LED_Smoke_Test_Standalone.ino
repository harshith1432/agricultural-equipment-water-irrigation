/**
 * Phase 1 — LED Smoke Test (standalone, no WiFi/cloud)
 *
 * Pure hardware sanity check for the exact wiring in the diagram:
 *   GPIO13 -> 220ohm resistor -> LED anode (+)
 *   LED cathode (-) -> GND
 *
 * No WiFi, no Firebase, no backend - just blinks GPIO13 so you can see
 * with your own eyes whether the LED/resistor/wiring is good, completely
 * independent of anything cloud-related. Once this blinks correctly,
 * flip back to the main ESP32_TTGO_LoRa32_IrrigationValve.ino (already
 * set to TEST_PHASE 1) for the full WiFi+cloud bring-up.
 */

#define LED_PIN 13

void setup() {
  Serial.begin(115200);
  delay(300);
  pinMode(LED_PIN, OUTPUT);
  digitalWrite(LED_PIN, LOW);
  Serial.println("[LED Smoke Test] Booted. Blinking GPIO13 every 500ms.");
}

void loop() {
  digitalWrite(LED_PIN, HIGH);
  Serial.println("[LED Smoke Test] GPIO13 = HIGH (LED should be ON)");
  delay(500);

  digitalWrite(LED_PIN, LOW);
  Serial.println("[LED Smoke Test] GPIO13 = LOW (LED should be OFF)");
  delay(500);
}
