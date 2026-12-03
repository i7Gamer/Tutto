/** Shared by Vite, the worker and its tests; bundled inline in the classic worker. */
export const SHA256_INTEGRITY_PREFIX = 'sha256-';

/**
 * External boot references in Tutto's Vite-generated HTML. Inline scripts
 * (including CDN additions) are not part of the application's build identity.
 * This compares generations, not document authenticity or arbitrary HTML.
 */
export function shellBootRefs(html) {
  const refs = new Set();
  // Consume complete scripts and comments, so their contents are not markup.
  // In an opening tag, a > inside a quoted value is not the tag delimiter.
  const tagAttributes = String.raw`(?:[^"'<>]|"[^"]*"|'[^']*')*`;
  const elements = new RegExp(
    String.raw`<!--[\s\S]*?-->|<script\b(${tagAttributes})>[\s\S]*?<\/script\s*>|<link\b(${tagAttributes})>`,
    'gi',
  );
  for (const [, script, link] of html.matchAll(elements)) {
    if (script === undefined && link === undefined) continue;
    const attributes = new Map();
    for (const [, name, double, single, bare] of (script ?? link).matchAll(/\s+([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
      attributes.set(name.toLowerCase(), double ?? single ?? bare);
    }
    if (script !== undefined) {
      const src = attributes.get('src');
      if (src && attributes.get('type')?.toLowerCase() === 'module') refs.add(`module:${src}`);
    } else {
      const href = attributes.get('href');
      const rel = attributes.get('rel')?.toLowerCase();
      if (href && (rel === 'stylesheet' || rel === 'modulepreload')) refs.add(`${rel}:${href}`);
    }
  }
  return refs;
}
