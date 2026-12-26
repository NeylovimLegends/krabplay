// Russian is the source language. Another language is a file like en.js.
import en from './en.js';

const chosen = localStorage.getItem('lang');
export const lang = ['ru', 'en'].includes(chosen) ? chosen : navigator.language.startsWith('ru') ? 'ru' : 'en';
const texts = lang === 'en' ? en : {};

/** say('text') or say`text ${value}`: the text in the current language. */
export function say(text, ...values) {
  const key = Array.isArray(text) ? text.reduce((all, part, i) => `${all}{${i - 1}}${part}`) : text;
  return (texts[key] ?? key).replace(/\{(\d)\}/g, (whole, i) => (i in values ? values[i] : whole));
}

const patterns = Object.keys(texts).filter((key) => key.includes('{0}')).map((key) => [key,
  new RegExp(`^${key.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{\d\}/g, '(.*)')}$`, 's')]);
/** Translates a finished text that came from the Rust side. */
export function translate(text) {
  if (texts[text]) return texts[text];
  for (const [key, pattern] of patterns) {
    const found = text.match(pattern);
    if (found) return say(key, ...found.slice(1));
  }
  return text;
}

/** Translates what is written in index.html. */
export function translatePage() {
  document.documentElement.lang = lang;
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    const { nodeValue } = walk.currentNode;
    if (nodeValue.trim()) walk.currentNode.nodeValue = nodeValue.replace(nodeValue.trim(), () => say(nodeValue.trim()));
  }
  for (const name of ['title', 'aria-label']) {
    document.querySelectorAll(`[${name}]`).forEach((el) => el.setAttribute(name, say(el.getAttribute(name))));
  }
}
