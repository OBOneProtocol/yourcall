'use strict';

// Removes terminal control sequences and control characters from text that
// came from an agent, so it cannot redraw the screen or hide what it says.

const ANSI = new RegExp(
  [
    '\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)?', // OSC
    '\\u001b\\[[0-?]*[ -/]*[@-~]', // CSI
    '\\u001b[PX^_][^\\u001b]*(?:\\u001b\\\\)?', // DCS, SOS, PM, APC
    '\\u001b[ -/]*[0-~]', // other two-byte escapes
    '\\u009b[0-?]*[ -/]*[@-~]', // 8-bit CSI
  ].join('|'),
  'g'
);
// C0 controls except tab and newline, DEL, C1 controls, bidi overrides and
// zero-width characters that can disguise text.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g;

/**
 * Keep line breaks and tabs, drop everything else that is not plain text.
 * @param {unknown} text
 * @returns {string}
 */
function clean(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(ANSI, '')
    .replace(CONTROL, '');
}

/**
 * Same as clean, but flattened to a single line.
 * @param {unknown} text
 * @returns {string}
 */
function oneLine(text) {
  return clean(text).replace(/\s*\n\s*/g, ' ').replace(/\t/g, ' ').trim();
}

const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const MAX_DISPLAY = 200;

/**
 * Like clean, but zero-width and bidirectional characters are shown as visible
 * escapes (<U+202E>) instead of being deleted, so a person can see that they
 * are there. Newlines and tabs stay.
 * @param {unknown} text
 */
function visible(text) {
  const withMarks = String(text ?? '').replace(INVISIBLE, (c) => `<U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}>`);
  return clean(withMarks);
}

/** @param {unknown} text */
function visibleOneLine(text) {
  return visible(text).replace(/\s*\n\s*/g, ' ').replace(/\t/g, ' ').trim();
}

/**
 * A file name for a list shown to a person: visible escapes, long runs of
 * spaces collapsed with a note, and a length limit with a note.
 * @param {unknown} name
 */
function displayName(name) {
  let s = visibleOneLine(name).replace(/ {4,}/g, (m) => `[${m.length} spaces]`);
  if (s.length > MAX_DISPLAY) s = `${s.slice(0, MAX_DISPLAY)}[name cut short, ${s.length} characters in all]`;
  return s;
}

module.exports = { clean, oneLine, visible, visibleOneLine, displayName };
