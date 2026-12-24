/**
 * Portable HTML parser and DOM tree.
 *
 * Public surface:
 *   parseHtml(source)      -> Document with implied html/head/body
 *   parseFragment(source)  -> DocumentFragment for innerHTML-style parsing
 *   tokenize(source)       -> raw token stream (diagnostics/tests)
 *   Document/Element/Text/... node classes and serializeNode()
 */

export {
  parseHtml,
  parseFragment,
  Comment,
  Document,
  DocumentFragment,
  Doctype,
  Element,
  Text,
} from './parse.js';

export {
  Node,
  serializeNode,
  escapeText,
  escapeAttribute,
  isRawTextElement,
  ELEMENT_NODE,
  TEXT_NODE,
  COMMENT_NODE,
  DOCUMENT_NODE,
  DOCTYPE_NODE,
  DOCUMENT_FRAGMENT_NODE,
  VOID_ELEMENTS,
} from './dom.js';

export { Tokenizer, tokenize } from './tokenizer.js';
export {
  Event,
  CustomEvent,
  EventListener,
  EventTarget,
  NONE,
  CAPTURING_PHASE,
  AT_TARGET,
  BUBBLING_PHASE,
} from './events.js';
export {
  parseSelector,
  parseNth,
  matchesSelector,
  querySelector,
  querySelectorAll,
  closest,
} from './selectors.js';
export { decodeEntities, fromCodePoint, namedEntity, NAMED_ENTITIES } from './entities.js';
