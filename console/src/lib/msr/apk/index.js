/**
 * Owned Android packaging pipeline.
 *
 * The modules here replace the `aapt2` + `apksigner` part of an Android build:
 * Android XML is parsed and compiled to binary XML, value and file resources
 * are linked into `resources.arsc`, the ZIP container is written with the
 * alignment the platform expects, and APK Signature Scheme v2/v3 blocks are
 * produced and verified. Everything is pure JavaScript; no Android SDK,
 * keystore, jarsigner or external zip tool is involved.
 *
 * Typical use:
 *
 * ```js
 * import { buildApk, signApk, generateKeyPair, createSelfSignedCertificate } from './lib/apk/index.js';
 * const { apk } = buildApk(new Map([['AndroidManifest.xml', manifestXml]]));
 * const key = generateKeyPair({ type: 'rsa', bits: 2048 });
 * const certificate = createSelfSignedCertificate({ key, subject: 'CN=Example' });
 * const signed = signApk(apk, { key, certificates: [certificate] });
 * ```
 */

export {
  ANDROID_NS, ANDROID_ATTR_IDS, androidAttrId,
} from './android-attrs.js';
export {
  ATTR_FORMAT, ANDROID_ATTR_ENUMS, ANDROID_ATTR_FORMATS,
  androidAttrEnum, androidAttrFormat,
} from './android-attr-formats.js';
export {
  ANDROID_RESOURCE_IDS, androidResourceId, resolveAndroidResource,
} from './android-resources.js';
export {
  XmlError, attribute, parseXml, textContent, walkXml,
} from './xml.js';
export {
  TYPE_ATTRIBUTE, TYPE_DIMENSION, TYPE_FLOAT, TYPE_FRACTION,
  TYPE_INT_BOOLEAN, TYPE_INT_COLOR_ARGB8, TYPE_INT_DEC, TYPE_INT_HEX,
  TYPE_NULL, TYPE_REFERENCE, TYPE_STRING,
  decodeAxml, decodeStringPool, encodeAxml, encodeStringPool,
} from './axml.js';
export {
  ArscError, assignResourceIds, configKey, configQualifiers, decodeConfig,
  decodeResourceTable, encodeConfig, encodeResourceTable, encodeComplex,
  parseColor, parseResourceConfig,
} from './arsc.js';
export {
  ApkBuildError, buildApk, normalizeProject,
} from './builder.js';
export {
  APK_SIGNATURE_V2_BLOCK_ID, APK_SIGNATURE_V3_BLOCK_ID,
  CONTENT_DIGEST_CHUNKED_SHA256, CONTENT_DIGEST_CHUNKED_SHA512,
  CONTENT_DIGEST_VERITY_CHUNKED_SHA256,
  SIGNATURE_ALGORITHM_ECDSA_P256_SHA256, SIGNATURE_ALGORITHM_NAMES,
  SIGNATURE_ALGORITHM_RSA_PKCS1_SHA256, SignError,
  chunkedSha256, createSelfSignedCertificate, decodeCertificate,
  encodeCertificatePem, encodePrivateKeyPem, generateKeyPair, loadPrivateKey,
  signApk, stripApkSigningBlock, verifyApk,
} from './sign.js';
export {
  ZIP_ALIGNMENT_EXTRA_ID, ZIP_METHOD_DEFLATE, ZIP_METHOD_STORE, ZipError,
  apkSigningBlockOffset, findApkSigningBlock, listZip, readZip, writeZip,
} from '../stdlib/zip.js';
