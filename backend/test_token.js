const { verifyDeviceToken } = require('./services/deviceWsManager.js');

const token = '4baa803fe1b9f8a1345c5ba6843466abba2e7bef3e92099fd2dccf9571ce678b';
const deviceRecord = {
  deviceTokenHash: 'pbkdf2$100000$494d2a9eae4927c5823bf7fcc39a9a05$47a9ce8c67e074d0ef6fce600478cbd59362452fdb046cf35aa6632ba9e7ad73',
  device_token_hash: 'pbkdf2$100000$494d2a9eae4927c5823bf7fcc39a9a05$47a9ce8c67e074d0ef6fce600478cbd59362452fdb046cf35aa6632ba9e7ad73'
};

const result = verifyDeviceToken(token, deviceRecord);
console.log('verifyDeviceToken result:', result);