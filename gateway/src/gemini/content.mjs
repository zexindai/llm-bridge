import { invalid } from '../standard/errors.mjs';

const DATA_IMAGE_RE = /^data:(image\/[a-zA-Z0-9.+-]+)(?:;[^,]*)?;base64,([A-Za-z0-9+/=\s]+)$/i;

const EXT_MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.heic', 'image/heic'],
  ['.heif', 'image/heif'],
]);

function inferImageMime(pathname) {
  const lower = pathname.toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot >= 0) {
    const mime = EXT_MIME.get(lower.slice(dot));
    if (mime) return mime;
  }
  // AI Platform FileData.mimeType is required.
  return 'image/png';
}

export function imagePart(url, path) {
  if (typeof url !== 'string' || !url.length) {
    invalid(path, 'Expected a base64 data image URL or an HTTP(S) image URL.');
  }
  if (url.toLowerCase().startsWith('data:')) {
    const match = DATA_IMAGE_RE.exec(url);
    if (!match) invalid(path, 'Expected a base64 data image URL or an HTTP(S) image URL.');
    const data = match[2].replace(/\s+/g, '');
    if (!data.length || data.length % 4 !== 0) {
      invalid(path, 'Expected a base64 data image URL or an HTTP(S) image URL.');
    }
    return { inlineData: { mimeType: match[1].toLowerCase(), data } };
  }
  let parsed;
  try { parsed = new URL(url); } catch { invalid(path, 'Expected a base64 data image URL or an HTTP(S) image URL.'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    invalid(path, 'Expected a base64 data image URL or an HTTP(S) image URL.');
  }
  return { fileData: { mimeType: inferImageMime(parsed.pathname), fileUri: url } };
}

export function responsesContentParts(content, path, { allowImages = true } = {}) {
  if (typeof content === 'string') return [{ text: content }];
  if (!Array.isArray(content)) return [];
  return content.map((part, i) => {
    const p = `${path}[${i}]`;
    switch (part.type) {
      case 'input_text':
      case 'output_text':
        return { text: part.text };
      case 'refusal':
        return { text: part.refusal };
      case 'input_image':
        if (!allowImages) invalid(p, 'Images are not supported in this message.');
        return imagePart(part.image_url, p + '.image_url');
      default:
        invalid(p + '.type', 'Unsupported content part type.');
    }
  });
}

// Scheme C (§6.1): fold mid-conversation developer/system instructions into the user turn.
export function developerParts(parts) {
  const out = parts.map(part => ({ ...part }));
  const textIndex = out.findIndex(part => typeof part.text === 'string');
  if (textIndex >= 0) {
    out[textIndex] = { ...out[textIndex], text: `[Developer instruction]\n${out[textIndex].text}` };
  } else {
    out.unshift({ text: '[Developer instruction]' });
  }
  return out;
}

export function functionResponsePart(output, { id, name, path }) {
  const responseId = id !== undefined ? { id } : {};
  if (typeof output === 'string') {
    return { functionResponse: { ...responseId, name, response: { output } } };
  }
  const texts = [];
  const parts = [];
  output.forEach((part, i) => {
    const p = `${path}[${i}]`;
    if (part.type === 'input_text' || part.type === 'output_text') texts.push(part.text);
    else if (part.type === 'refusal') texts.push(part.refusal);
    else if (part.type === 'input_image') parts.push(imagePart(part.image_url, p + '.image_url'));
    else invalid(p + '.type', 'Unsupported tool output content part type.');
  });
  return {
    functionResponse: {
      ...responseId,
      name,
      response: { output: texts.join('\n') },
      ...(parts.length ? { parts } : {}),
    },
  };
}

export function pushTurn(contents, role, parts) {
  if (!parts.length) return;
  if (contents.at(-1)?.role === role) contents.at(-1).parts.push(...parts);
  else contents.push({ role, parts: [...parts] });
}

export function chatContentParts(content, path, { allowImages = true } = {}) {
  if (typeof content === 'string') return [{ text: content }];
  if (!Array.isArray(content)) return [];
  return content.map((part, i) => {
    const p = `${path}[${i}]`;
    switch (part.type) {
      case 'text':
        return { text: part.text };
      case 'refusal':
        return { text: part.refusal };
      case 'image_url':
        if (!allowImages) invalid(p, 'Images are not supported in this message.');
        return imagePart(part.image_url.url, p + '.image_url.url');
      default:
        invalid(p + '.type', 'Unsupported content part type.');
    }
  });
}

export function chatToolResponsePart(content, { id, name, path }) {
  const responseId = id !== undefined ? { id } : {};
  if (typeof content === 'string') {
    return { functionResponse: { ...responseId, name, response: { output: content } } };
  }
  const texts = [];
  const parts = [];
  content.forEach((part, i) => {
    const p = `${path}[${i}]`;
    if (part.type === 'text') texts.push(part.text);
    else if (part.type === 'refusal') texts.push(part.refusal);
    else if (part.type === 'image_url') parts.push(imagePart(part.image_url.url, p + '.image_url.url'));
    else invalid(p + '.type', 'Unsupported tool output content part type.');
  });
  return {
    functionResponse: {
      ...responseId,
      name,
      response: { output: texts.join('\n') },
      ...(parts.length ? { parts } : {}),
    },
  };
}
