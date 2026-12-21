#include "Autonomy.h"
#include <Arduino.h>

Autonomy::Autonomy()
    : altitudePID(1.0, 0.0, 0.0), 
    latitudePID(1.0, 0.0, 0.0), 
    longitudePID(1.0, 0.0, 0.0),
    yawPID(1.0, 0.0, 0.0)
{}
    
void Autonomy::begin(GPS &gps, Barometer &baro){
    gps.begin();
    baro.begin();
    updateHomePos(gps, baro);

    altitudePID.resetPID();
    latitudePID.resetPID();
    longitudePID.resetPID();
    yawPID.resetPID();
}

void Autonomy::executeAutonomy(
    GPS &gps, 
    Barometer &baro, 
    double targetAltitude, 
    double targetLatitude, 
    double targetLongitude, 
    double targetYaw, 
    double currentYaw,
    double dt
){
    update(gps, baro);
    updateFaults();
    updateTelemetry();

    //this math wont work yet
    altitudeError = targetAltitude - (baroAltitude - homeAltitude);
    if(gps.locationValid()){
        latitudeError = targetLatitude - gpsLatitude;
        longitudeError = targetLongitude - gpsLongitude;
        pitchOut = constrain((float)latitudePID.exePID(latitudeError, dt), -10.0f, 10.0f);
        rollOut = constrain((float)longitudePID.exePID(longitudeError, dt), -10.0f, 10.0f);
    
    } else {
        latitudeError = 0.0;
        longitudeError = 0.0;
        pitchOut = 0.0f;
        rollOut = 0.0f;
        latitudePID.resetPID();
        longitudePID.resetPID();
    }
    yawError = targetYaw - currentYaw;
    if (yawError > 180.0)  yawError -= 360.0;
    if (yawError <= -180.0) yawError += 360.0;

    throttleOut = constrain(hoverThrottle + (float)altitudePID.exePID(altitudeError, dt), 1000.0f, 1700.0f); //TODO: placeholder values!!
    yawOut = constrain((float)yawPID.exePID(yawError, dt), -10.0f, 10.0f);
}

void Autonomy::update(GPS &gps, Barometer &baro) {
    baro.update();
    gps.update();
    baroPressure = baro.getPressure();
    baroAltitude = baro.getAltitude(baroPressure);
    if (gps.locationValid()){
        gpsLatitude = gps.locationLat();
        gpsLongitude = gps.locationLong();
    }
}

float Autonomy::getResultingThrottle(){
    return throttleOut;
}

float Autonomy::getResultingPitch(){
    return pitchOut;
}

float Autonomy::getResultingRoll(){
    return rollOut;
}

float Autonomy::getResultingYaw(){
    return yawOut;
}

void Autonomy::updateHomePos(GPS &gps, Barometer &baro) {
    baro.update();
    gps.update();
    homeAltitude = baro.getAltitude(baro.getPressure());
    if (gps.locationValid()){
        homeLatitude = gps.locationLat();
        homeLongitude = gps.locationLong(); 
    }
}
void Autonomy::updateTargetPos() {}
void Autonomy::updateFaults() {}
void Autonomy::updateTelemetry() {}
