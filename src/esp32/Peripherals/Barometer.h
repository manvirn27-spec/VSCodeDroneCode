#ifndef BAROMETER_H
#define BAROMETER_H

#include <Arduino.h>
#include <Adafruit_LPS2X.h>
#include <Adafruit_Sensor.h>
#include <Wire.h>
#include <cmath>

class Barometer{
    public:
        int8_t update();
        int8_t begin(); //ENSURE NOT CALLED IN FLIGHT. uses delay()

        float getAltitude(float pressure); //Units: Feet, relative to start
        float getPressure(); //Units: inHg
        float getTemperature(); //Units: F

        void printAll();
    private:
        Adafruit_LPS25 lps;
        float initialPressure;
        float altitude;
        float pressure;
        float temperature;


        //test variables
        float numSuccess = 0;
        float numFail = 0;
        uint32_t lastTime = 0;

};

#endif
