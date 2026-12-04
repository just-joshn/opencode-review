/**
 * @param {Uint8Array} bytes
 * @returns {number} The length of the longest valid UTF-8 prefix.
 */
function validUtf8Prefix(bytes) {
  let index = 0;
  while (index < bytes.length) {
    const lead = bytes[index] ?? 0;
    let length = 1;
    let minimum = 0;
    if (lead >= 0xc2 && lead <= 0xdf) length = 2;
    else if (lead >= 0xe0 && lead <= 0xef) {
      length = 3;
      minimum = 0x800;
    } else if (lead >= 0xf0 && lead <= 0xf4) {
      length = 4;
      minimum = 0x10000;
    } else if (lead >= 0x80) return index;
    if (index + length > bytes.length) return index;
    let point = length === 1 ? lead : lead & (0xff >> (length + 1));
    for (let offset = 1; offset < length; offset += 1) {
      const next = bytes[index + offset] ?? 0;
      if ((next & 0xc0) !== 0x80) return index;
      point = (point << 6) | (next & 0x3f);
    }
    if (
      point < minimum ||
      point > 0x10ffff ||
      (point >= 0xd800 && point <= 0xdfff)
    )
      return index;
    index += length;
  }
  return index;
}

/**
 * @param {Uint8Array} bytes
 * @param {string} encoding
 * @param {boolean} littleEndian
 * @returns {{ text: string } | { error: string }}
 */
function decodeUtf16(bytes, encoding, littleEndian) {
  const failure = {
    error: `input looked like ${encoding} but could not be decoded. Convert it to UTF-8 and retry.`,
  };
  if (bytes.length % 2 !== 0) return failure;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const units = [];
  for (let offset = 0; offset < bytes.length; offset += 2)
    units.push(view.getUint16(offset, littleEndian));
  let text = "";
  for (let start = 0; start < units.length; start += 4096)
    text += String.fromCharCode(...units.slice(start, start + 4096));
  return text.isWellFormed() ? { text } : failure;
}

/**
 * Decodes piped prompt bytes: a UTF-8 byte order mark is dropped, UTF-16 with
 * a byte order mark is decoded and anything else must be valid UTF-8.
 *
 * @param {Uint8Array} input
 * @returns {{ text: string } | { error: string }}
 */
export function decodePrompt(input) {
  const bytes =
    input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf
      ? input.subarray(3)
      : input;
  const starts = (/** @type {number[]} */ ...prefix) =>
    prefix.every((byte, index) => bytes[index] === byte);
  const unsupported = (/** @type {string} */ encoding) => ({
    error: `input appears to be ${encoding}. Convert it to UTF-8 and retry.`,
  });
  if (starts(0xff, 0xfe, 0x00, 0x00)) return unsupported("UTF-32LE");
  if (starts(0x00, 0x00, 0xfe, 0xff)) return unsupported("UTF-32BE");
  if (starts(0xff, 0xfe))
    return decodeUtf16(bytes.subarray(2), "UTF-16LE", true);
  if (starts(0xfe, 0xff))
    return decodeUtf16(bytes.subarray(2), "UTF-16BE", false);
  const valid = validUtf8Prefix(bytes);
  if (valid !== bytes.length) {
    return {
      error: `input is not valid UTF-8 (invalid byte at offset ${String(valid)}). Convert it to UTF-8 and retry (e.g., \`iconv -f <ENC> -t UTF-8 prompt.txt\`).`,
    };
  }
  return { text: new TextDecoder().decode(bytes) };
}
