/**
 * File: html-depth.ts
 * Purpose: estimate how deeply a page's HTML is nested, in one linear pass, before any
 *   parser sees it.
 * Why: both HTML parsers we have slow down sharply on very deep nesting:
 *   - parse5's scope checks walk the open-element stack on every tag;
 *   - htmlparser2 unshifts onto its stack.
 *   domutils (the tree helpers behind cheerio's text() and selectors) also recurses, and
 *   overflows the call stack at a few thousand levels.
 *   A hostile page of 30 KB could crash a check. One of 3 MB could hold the worker for
 *   minutes.
 *   Chromium stops nesting at 512 levels, so a deeper page is already broken in browsers.
 *   We report it rather than parse it.
 *
 * Security: the scan must not be fooled into seeing a shallow page that parse5 then
 *   builds deep. So it tokenizes tags the way the HTML standard does:
 *   - tag names run to whitespace, "/" or ">";
 *   - attribute values are quoted only after "=";
 *   - comments end at "-->", "--!>", or straight away for "<!-->";
 *   - raw-text elements (script, style, textarea, title, noscript, ...) are skipped only
 *     in HTML, not inside SVG or MathML;
 *   - "/>" closes a tag only inside SVG or MathML (in HTML, <div/> opens a div);
 *   - HTML tags inside SVG ("breakout" tags such as <div> or <p>) end the SVG, as in
 *     parse5;
 *   - an unterminated tag, quote, comment or raw-text element ends the scan, because
 *     parse5 treats the rest as text too.
 *   Where it can't follow parse5 exactly, it errs towards counting more:
 *   - a closing tag searches at most 32 levels up for its opener, and is otherwise
 *     ignored;
 *   - tags HTML often leaves unclosed (p, li, td, ...) are not counted, which costs at
 *     most a small constant factor (table > tbody > tr > td counts once).
 *   Each character is visited a bounded number of times.
 */

/** Chromium's tree-depth limit (kMaximumHTMLParserDOMTreeDepth). */
export const MAX_NESTING = 512;

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr", "keygen", "command", "basefont", "bgsound", "frame", "image"]);
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext"]);
/** Often left unclosed, and closed implicitly by the next sibling: not counted as a level. */
const IMPLIED = new Set(["p", "li", "dt", "dd", "option", "optgroup", "tr", "td", "th", "thead", "tbody", "tfoot", "colgroup", "caption", "rb", "rt", "rtc", "rp", "html", "head", "body"]);
/** HTML start tags that end SVG/MathML content (parse5's "breakout" list; font always). */
const BREAKOUT = new Set(["b", "big", "blockquote", "body", "br", "center", "code", "dd", "div", "dl", "dt", "em", "embed", "h1", "h2", "h3", "h4", "h5", "h6", "head", "hr", "i", "img", "li", "listing", "menu", "meta", "nobr", "ol", "p", "pre", "ruby", "s", "small", "span", "strong", "strike", "sub", "sup", "table", "tt", "u", "ul", "var", "font"]);
/** Inside SVG/MathML, these hold ordinary HTML again. */
const INTEGRATION = new Set(["foreignobject", "desc", "title", "mi", "mo", "mn", "ms", "mtext", "annotation-xml"]);
const CLOSE_SEARCH = 32;

const isSpace = (c: string) => c === " " || c === "\n" || c === "\t" || c === "\f" || c === "\r";
const isAlpha = (c: string) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z");

/** End of a tag starting at `j` (just after its name): index of ">" and whether it was "/>". -1 if unterminated. */
function tagEnd(s: string, j: number): [number, boolean] {
  let state: "before" | "name" | "after" | "value" | "unquoted" = "before";
  for (let k = j; k < s.length; k++) {
    const c = s[k];
    if (state === "unquoted") {
      if (isSpace(c)) state = "before";
      else if (c === ">") return [k, false];
      continue;
    }
    if (state === "value") {
      if (isSpace(c)) continue;
      if (c === '"' || c === "'") {
        const close = s.indexOf(c, k + 1);
        if (close === -1) return [-1, false];
        k = close;
        state = "before"; // after a quoted value parse5 reconsumes as before-name
        continue;
      }
      if (c === ">") return [k, false];
      state = "unquoted";
      continue;
    }
    if (c === ">") return [k, false];
    if (c === "/") {
      if (s[k + 1] === ">") return [k + 1, true];
      state = "before";
      continue;
    }
    if (isSpace(c)) {
      if (state === "name") state = "after";
      continue;
    }
    if (c === "=" && (state === "name" || state === "after")) {
      state = "value";
      continue;
    }
    state = "name"; // a new attribute name (or more of one); "=" first is part of the name
  }
  return [-1, false];
}

interface Open {
  name: string;
  /** Whether this element's children are SVG/MathML (true) or HTML (false). */
  foreignInside: boolean;
}

/** Deepest estimated nesting; returns early with a value above `limit` once it is passed. */
export function nestingDepth(html: string, limit = MAX_NESTING): number {
  const s = html.toLowerCase();
  const stack: Open[] = [];
  const foreign = () => stack.length > 0 && stack[stack.length - 1].foreignInside;
  let max = 0;
  let i = 0;
  while ((i = s.indexOf("<", i)) !== -1) {
    const next = s[i + 1] ?? "";

    if (next === "!") {
      if (s.startsWith("<!--", i)) {
        if (s.startsWith("<!-->", i)) { i += 5; continue; }
        if (s.startsWith("<!--->", i)) { i += 6; continue; }
        const a = s.indexOf("-->", i + 4);
        const b = s.indexOf("--!>", i + 4);
        if (a === -1 && b === -1) break;
        i = a === -1 ? b + 4 : b === -1 ? a + 3 : Math.min(a + 3, b + 4);
        continue;
      }
      if (foreign() && s.startsWith("<![cdata[", i)) {
        const e = s.indexOf("]]>", i + 9);
        if (e === -1) break;
        i = e + 3;
        continue;
      }
      const e = s.indexOf(">", i + 2); // doctype or bogus comment
      if (e === -1) break;
      i = e + 1;
      continue;
    }
    if (next === "?") {
      const e = s.indexOf(">", i + 2);
      if (e === -1) break;
      i = e + 1;
      continue;
    }

    const closing = next === "/";
    const nameStart = closing ? i + 2 : i + 1;
    if (!isAlpha(s[nameStart] ?? "")) {
      if (closing) {
        // "</>" is dropped; "</" + other is a bogus comment to ">"; "</" at the end is text.
        if (nameStart >= s.length) break;
        const e = s.indexOf(">", nameStart);
        if (e === -1) break;
        i = e + 1;
      } else i++;
      continue;
    }
    let k = nameStart;
    while (k < s.length && !isSpace(s[k]) && s[k] !== "/" && s[k] !== ">") k++;
    const name = s.slice(nameStart, k);
    const [end, selfClosing] = tagEnd(s, k);
    if (end === -1) break;
    i = end + 1;

    if (closing) {
      for (let d = stack.length - 1; d >= 0 && d >= stack.length - CLOSE_SEARCH; d--) {
        if (stack[d].name === name) {
          stack.length = d;
          break;
        }
      }
      continue;
    }

    if (foreign() && BREAKOUT.has(name)) {
      // parse5 pops back to the nearest HTML element, then handles the tag as HTML.
      while (stack.length > 0 && stack[stack.length - 1].foreignInside) stack.pop();
    }
    const inForeign = foreign();
    if (!inForeign) {
      if (RAW_TEXT.has(name)) {
        const e = s.indexOf(`</${name}`, i);
        if (e === -1) break;
        i = e;
        continue;
      }
      if (VOID.has(name) || IMPLIED.has(name)) continue;
    } else if (selfClosing) continue;

    const foreignInside = name === "svg" || name === "math" ? true : inForeign && INTEGRATION.has(name) ? false : inForeign;
    stack.push({ name, foreignInside });
    if (stack.length > max) {
      max = stack.length;
      if (max > limit) return max;
    }
  }
  return max;
}
