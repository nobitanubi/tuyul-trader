// Generate pasangan kunci VAPID untuk Web Push Tuyul Trader.
// Jalankan SEKALI oleh operator:  node scripts/generate-vapid.mjs
// Salin hasilnya ke env server (Vercel/VPS), JANGAN commit, jangan
// bagikan VAPID_PRIVATE_KEY ke siapa pun. Mengganti kunci membuat
// subscription push lama tidak valid (pengguna subscribe ulang).
import { generateKeyPairSync } from "node:crypto";

const { publicKey, privateKey } = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
});
const pubJwk = publicKey.export({ format: "jwk" });
const privJwk = privateKey.export({ format: "jwk" });
const rawPublic = Buffer.concat([
  Buffer.from([0x04]),
  Buffer.from(pubJwk.x, "base64url"),
  Buffer.from(pubJwk.y, "base64url"),
]);
console.log(`VAPID_PUBLIC_KEY=${rawPublic.toString("base64url")}`);
console.log(`VAPID_PRIVATE_KEY=${privJwk.d}`);
console.log("VAPID_SUBJECT=mailto:admin@example.com  # ganti email operator");
