const { getFirestore } = require("firebase-admin/firestore");
const { defineString } = require("firebase-functions/params");

const FIRESTORE_DATABASE_ID = defineString("FIRESTORE_DATABASE_ID", {
  default: "(default)",
  description: "Cloud Firestore database ID ('(default)' or named database ID)"
});

function getDb() {
  const databaseId = (FIRESTORE_DATABASE_ID.value() || process.env.FIRESTORE_DATABASE_ID || "").trim() || "(default)";
  return getFirestore(databaseId);
}

module.exports = { FIRESTORE_DATABASE_ID, getDb };
