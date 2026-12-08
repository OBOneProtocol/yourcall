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

module.exports = { clean, oneLine };
