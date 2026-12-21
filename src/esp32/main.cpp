#include <Arduino.h>

#include "driver/ledc.h"
#include "Peripherals/IMU.h"
#include "Peripherals/Barometer.h"
#include "Peripherals/LED.h"
#include "Peripherals/Receiver.h"
#include "Peripherals/GPS.h"

#include "Control System/FlightController.h"

IMU imu{0.501};
Barometer baro;
Receiver receiver;
FlightController fc;
LED leds;
GPS gps;

int16_t compassX;
int16_t compassY;
int16_t compassZ;

int8_t overallErrorCode;
int8_t gpsErrorCode;
int8_t imuErrorCode;
int8_t baroErrorCode;

void indicateErrors(){
  if(imuErrorCode != 0)
  overallErrorCode = imuErrorCode;
  else if(baroErrorCode != 0)
  overallErrorCode = baroErrorCode;
  else if(gpsErrorCode != 0)
    overallErrorCode = gpsErrorCode;
  else
    overallErrorCode = 0;

  leds.indicateFaults(overallErrorCode);
}

void setup(){
  Serial.begin(115200);
  fc.begin();

  imu.begin();
  baro.begin();
  receiver.begin();
  gpsErrorCode = gps.begin();

  leds.begin();
  leds.indicateStartup();
  Serial.println(gpsErrorCode);
  delay(3000);
}

void loop(){
  imu.update();
  receiver.update();
  fc.executeRate(imu, receiver, leds);

  //gps/compass safe gaurd to prevent blocking
  if(gpsErrorCode == 0){
    gps.readCompass(compassX, compassY, compassZ);
    gps.update();
  }

  indicateErrors();
}

