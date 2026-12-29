#!/usr/bin/env node
/**
 * Generate a fresh persistent RSA-2048 keypair for JARVIS BYOK sealed secrets.
 * Prints single-line escaped PEM values ready for Vercel Environment Variables.
 * Never writes keys to disk or commits them anywhere.
 *
 * Usage:
 *   node tools/generate-byok-keypair.mjs
 */
import crypto from 'node:crypto';

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});

const escapePem = pem => String(pem).trim().replace(/\r?\n/g, '\\n');

console.log('# Paste these two values into Vercel -> Settings -> Environment Variables');
console.log('# (Production + Preview), then redeploy. Never commit the private key.\n');
console.log(`JARVIS_BYOK_PUBLIC_KEY=${escapePem(publicKey)}`);
console.log('');
console.log(`JARVIS_BYOK_PRIVATE_KEY=${escapePem(privateKey)}`);
