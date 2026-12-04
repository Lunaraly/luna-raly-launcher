'use strict';
const { safeStorage } = require('electron');

/** 用系统凭据加密（Windows 走 DPAPI），不可用时退回 base64 并标记 */
function encrypt(text) {
  if (!text) return '';
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return 'enc:' + safeStorage.encryptString(text).toString('base64');
    }
  } catch { /* fallthrough */ }
  return 'raw:' + Buffer.from(text, 'utf8').toString('base64');
}

function decrypt(payload) {
  if (!payload) return '';
  try {
    if (payload.startsWith('enc:')) {
      return safeStorage.decryptString(Buffer.from(payload.slice(4), 'base64'));
    }
    if (payload.startsWith('raw:')) {
      return Buffer.from(payload.slice(4), 'base64').toString('utf8');
    }
    return payload;
  } catch {
    return '';
  }
}

function isEncrypted(payload) {
  return typeof payload === 'string' && payload.startsWith('enc:');
}

module.exports = { encrypt, decrypt, isEncrypted };
