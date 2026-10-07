import crypto from 'node:crypto';

/**
 * Cifrado del endpoint de Flows de WhatsApp (el mismo esquema que el
 * `encryption.js` de los bots):
 *  - Meta manda la clave AES cifrada con la clave pública del negocio (RSA-OAEP SHA-256),
 *    el cuerpo cifrado con AES-128-GCM y el vector inicial.
 *  - La respuesta se cifra con la misma clave AES y el vector inicial invertido bit a bit.
 */

export class FlowCryptoError extends Error {
  constructor(message, statusCode = 421) {
    super(message);
    this.name = 'FlowCryptoError';
    this.statusCode = statusCode;
  }
}

/** Normaliza una clave PEM pegada en un campo de texto (saltos "\n" literales, sin saltos, con comillas). */
export function normalizePem(raw = '') {
  let s = String(raw ?? '').trim().replace(/^["']|["']$/g, '').replace(/\\n/g, '\n').replace(/\r/g, '');
  const m = s.match(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/);
  if (!m) return s;
  const label = m[1];
  const body = m[2].replace(/\s+/g, '');
  const lines = body.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

/** Comprueba que la clave privada se puede cargar (y, si hay, con su passphrase). */
export function validatePrivateKey(pem, passphrase) {
  try {
    const key = crypto.createPrivateKey({ key: normalizePem(pem), format: 'pem', ...(passphrase ? { passphrase } : {}) });
    const pub = crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' });
    return { ok: true, publicKey: String(pub) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

export function decryptRequest(body, privatePem, passphrase) {
  const { encrypted_aes_key: encryptedAesKey, encrypted_flow_data: encryptedFlowData, initial_vector: initialVector } = body ?? {};
  if (!encryptedAesKey || !encryptedFlowData || !initialVector) throw new FlowCryptoError('Cuerpo del Flow incompleto', 400);

  let aesKey;
  try {
    aesKey = crypto.privateDecrypt(
      { key: crypto.createPrivateKey({ key: normalizePem(privatePem), format: 'pem', ...(passphrase ? { passphrase } : {}) }), padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      Buffer.from(encryptedAesKey, 'base64')
    );
  } catch (err) {
    // 421 le dice a WhatsApp que vuelva a pedir la clave pública (la del número cambió).
    throw new FlowCryptoError(`No se pudo descifrar la clave AES: ${err.message}`, 421);
  }

  const flowData = Buffer.from(encryptedFlowData, 'base64');
  const iv = Buffer.from(initialVector, 'base64');
  const TAG = 16;
  const encryptedBody = flowData.subarray(0, -TAG);
  const tag = flowData.subarray(-TAG);
  const decipher = crypto.createDecipheriv('aes-128-gcm', aesKey, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(encryptedBody), decipher.final()]).toString('utf8');
  return { decryptedBody: JSON.parse(decrypted), aesKeyBuffer: aesKey, initialVectorBuffer: iv };
}

export function encryptResponse(response, aesKeyBuffer, initialVectorBuffer) {
  const flippedIv = Buffer.from(initialVectorBuffer.map((b) => ~b & 0xff));
  const cipher = crypto.createCipheriv('aes-128-gcm', aesKeyBuffer, flippedIv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(response), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return encrypted.toString('base64');
}

/** Lado "Meta" del cifrado: solo para pruebas. */
export function encryptRequestForTest(payload, publicPem) {
  const aesKey = crypto.randomBytes(16);
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-128-gcm', aesKey, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  const encryptedAesKey = crypto.publicEncrypt({ key: publicPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, aesKey);
  return { encrypted_aes_key: encryptedAesKey.toString('base64'), encrypted_flow_data: data.toString('base64'), initial_vector: iv.toString('base64'), aesKey, iv };
}

export function decryptResponseForTest(b64, aesKey, iv) {
  const flippedIv = Buffer.from(iv.map((b) => ~b & 0xff));
  const buf = Buffer.from(b64, 'base64');
  const decipher = crypto.createDecipheriv('aes-128-gcm', aesKey, flippedIv);
  decipher.setAuthTag(buf.subarray(-16));
  return JSON.parse(Buffer.concat([decipher.update(buf.subarray(0, -16)), decipher.final()]).toString('utf8'));
}
