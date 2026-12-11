#pragma once
/**
 * LoRa Radio Driver Wrapper for SX1276/78 (TTGO LoRa32 V2.1)
 * Uses RadioLib library for clean abstraction
 */

#include <Arduino.h>
#include <RadioLib.h>

// Radio instance
extern SX1276 radio;

bool loraRadioInit();
bool loraRadioSend(const String& payload);
bool loraRadioReceive(String& payload, unsigned long timeoutMs = 0);
void loraRadioSetModeReceive();
void loraRadioSetModeStandby();
void loraRadioSleep();
void loraRadioWake();
int loraRadioGetRSSI();
float loraRadioGetSNR();
bool loraRadioIsReceiving();
