import crypto from 'crypto';

const PBKDF2_ITERATIONS = 100000;
const PBKDF2_KEYLEN = 32;
const PBKDF2_DIGEST = 'sha256';

function hashDeviceToken(rawToken) {
  if (typeof rawToken !== 'string' || !rawToken) return '';
  const salt = crypto.randomBytes(16);
  const derived = crypto.pbkdf2Sync(rawToken, salt, PBKDF2_ITERATIONS, PBKDF2_KEYLEN, PBKDF2_DIGEST);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

const token = '4baa803fe1b9f8a1345c5ba6843466abba2e7bef3e92099fd2dccf9571ce678b';

// Generate a new hash from this token
const newHash = hashDeviceToken(token);
console.log('New hash from token:', newHash);

// Stored hash
const storedHash = 'pbkdf2$100000$494d2a9eae4927c5823bf7fcc39a9a05$47a9ce8c67e074d0ef6fce600478cbd59362452fdb046cf35aa6632ba9e7ad73';
console.log('Stored hash:         ', storedHash);

// Now verify using the stored hash's salt
const parts = storedHash.split('$');
const [, iterStr, saltHex, hashHex] = parts;
const iterations = parseInt(iterStr, 10);
const salt = Buffer.from(saltHex, 'hex');
const derived = crypto.pbkdf2Sync(token, salt, iterations, hashHex.length / 2, PBKDF2_DIGEST);
const computedHash = derived.toString('hex');
console.log('Computed hash:       ', computedHash);
console.log('Stored hash (part):  ', hashHex);
console.log('Match:', computedHash === hashHex);