const admin = require("firebase-admin");
admin.initializeApp();

const { onLeafScanCreated } = require("./closedLoopSynergy");
const { actuateValve, emergencyShutOffAll, scheduledFailsafeCheck } = require("./valveController");
const { ingestMqttTelemetry } = require("./telemetryIngest");
const { registerDevice, assignDevice, getValveCommand, postValveAck, checkDeviceHeartbeats } = require("./valveDeviceBridge");

exports.onLeafScanCreated = onLeafScanCreated;
exports.actuateValve = actuateValve;
exports.emergencyShutOffAll = emergencyShutOffAll;
exports.scheduledFailsafeCheck = scheduledFailsafeCheck;
exports.ingestMqttTelemetry = ingestMqttTelemetry;
exports.registerDevice = registerDevice;
exports.assignDevice = assignDevice;
exports.getValveCommand = getValveCommand;
exports.postValveAck = postValveAck;
exports.checkDeviceHeartbeats = checkDeviceHeartbeats;
