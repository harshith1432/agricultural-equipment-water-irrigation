import crypto from 'crypto';

const PBKDF2_ITERATIONS = 100000;
const PBKDF2_KEYLEN = 32;
const PBKDF2_DIGEST = 'sha256';

// New token from enrollment
const token = '5514f5e1ded7a221aa8041869c7307f1c1c168c934a964c4f88155fc02225a8b';

// New stored hash
const storedHash = 'pbkdf2$100000$fc83f968dc40738c3114b1f4f0a822a6$b820815cd82174fb0f1a76847da2f6e4aca075d8d86a0fd98781a447d78e6592';

const parts = storedHash.split('$');
const [, iterStr, saltHex, hashHex] = parts;
const iterations = parseInt(iterStr, 10);
const salt = Buffer.from(saltHex, 'hex');
const derived = crypto.pbkdf2Sync(token, salt, iterations, hashHex.length / 2, PBKDF2_DIGEST);
const computedHash = derived.toString('hex');
console.log('Computed hash:       ', computedHash);
console.log('Stored hash (part):  ', hashHex);
console.log('Match:', computedHash === hashHex);