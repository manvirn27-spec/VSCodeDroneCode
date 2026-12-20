#include <Arduino.h>
#include <TelemetryFields.h>

// Stands in for the flight controller so the LoRa link can be tested on the bench.
#define POT_PIN 27
#define TX_PIN 14
// Must match ESP_BAUD in Sender.cpp.
#define TELEM_BAUD 115200

void setup() {
  Serial.begin(115200);
  Serial2.begin(TELEM_BAUD, SERIAL_8N1, -1, TX_PIN);
}

void loop() {
  // Fake flight data so the signed fields carry changing, negative values.
  TelemetryValues values;
  uint32_t now = millis();
  values.uptime = now / 1000.0;
  float t = values.uptime;
  values.armed = (now / 10000) % 2;
  // The pot stands in for the throttle stick.
  values.throttle = 1000 + analogReadMilliVolts(POT_PIN) * 1000 / 3300.0;
  values.roll = 15 * sinf(t);
  values.pitch = 8 * cosf(t);
  values.rollRate = 150 * cosf(t);
  values.pitchRate = -80 * sinf(t);
  values.yawRate = 300 * sinf(t / 2);
  values.rollSet = 160 * cosf(t);
  values.pitchSet = -90 * sinf(t);
  values.yawSet = 320 * sinf(t / 2);
  values.rollOut = (values.rollSet - values.rollRate) * 0.45;
  values.pitchOut = (values.pitchSet - values.pitchRate) * 0.45;
  values.yawOut = (values.yawSet - values.yawRate) * 3;
  values.alt = 10 + 15 * sinf(t / 4);

  char line[TELEMETRY_LINE_MAX];
  if (formatTelemetryLine(line, sizeof(line), values) > 0) {
    Serial2.println(line);
    Serial.println(line);
  }
  delay(50);
}
