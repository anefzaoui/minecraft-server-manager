'use strict';

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const browserModule = require('./helpers/browserModule');

const lib = () => browserModule('formRules');

test('a field that is fine has no message', async () => {
  const { validityMessage } = await lib();
  assert.equal(validityMessage({}), '');
  assert.equal(validityMessage({ valueMissing: false, tooShort: false }, { type: 'number' }), '');
});

test('each problem gets one sentence that says what to do', async () => {
  const { validityMessage } = await lib();
  const cases = [
    [{ valueMissing: true }, {}, 'Fill in this field.'],
    [{ valueMissing: true }, { type: 'checkbox' }, 'Tick this box to go on.'],
    [{ valueMissing: true }, { type: 'select' }, 'Pick one of these.'],
    [{ valueMissing: true }, { type: 'file' }, 'Pick a file.'],
    [{ badInput: true }, { type: 'number' }, 'Enter a number.'],
    [{ rangeOverflow: true }, { type: 'number', min: '0', max: '16' }, 'Enter a value from 0 to 16.'],
    [{ rangeUnderflow: true }, { type: 'number', min: '1' }, 'Enter 1 or more.'],
    [{ rangeOverflow: true }, { type: 'number', max: '9' }, 'Enter 9 or less.'],
    [{ stepMismatch: true }, { type: 'number', step: '512' }, 'Enter a value in steps of 512.'],
    [{ stepMismatch: true }, { type: 'number', step: '' }, 'Enter a whole number.'],
    [{ tooShort: true }, { minLength: 8, value: 'abcde' }, 'Use at least 8 characters (3 more).'],
    [{ tooLong: true }, { maxLength: 16 }, 'Use at most 16 characters.'],
    [{ typeMismatch: true }, { type: 'url' }, 'Enter a full link, such as https://example.com.'],
    [{ patternMismatch: true }, { hint: 'Only letters and numbers.' }, 'Only letters and numbers.'],
    [{ patternMismatch: true }, {}, 'Check this value.'],
    [{ customError: true }, { custom: 'That name is taken.' }, 'That name is taken.'],
  ];
  for (const [validity, field, expected] of cases) assert.equal(validityMessage(validity, field), expected);
});

test('an empty required field is asked for before anything else about it', async () => {
  const { validityMessage } = await lib();
  assert.equal(validityMessage({ valueMissing: true, patternMismatch: true }, { hint: 'x' }), 'Fill in this field.');
});

test('a dropped file is held to the accept list', async () => {
  const { fileAccepted } = await lib();
  const zip = { name: 'World.ZIP', type: 'application/x-zip-compressed' };
  assert.equal(fileAccepted(zip, '.zip,application/zip'), true);
  assert.equal(fileAccepted(zip, '.jar'), false);
  assert.equal(fileAccepted({ name: 'a.png', type: 'image/png' }, 'image/*'), true);
  assert.equal(fileAccepted({ name: 'a.txt', type: 'text/plain' }, 'image/*, text/plain'), true);
  assert.equal(fileAccepted({ name: 'a.exe', type: '' }, 'image/*'), false);
  assert.equal(fileAccepted({ name: 'a.exe', type: '' }, ''), true);
});

test('a field nobody touched is not held against someone who saves something else', async () => {
  const { wasEdited } = await lib();
  assert.equal(wasEdited({ value: '256', defaultValue: '256', validity: {} }), false);
  assert.equal(wasEdited({ value: '511', defaultValue: '', validity: {} }), true);
  assert.equal(wasEdited({ value: '', defaultValue: '', validity: { badInput: true } }), true, 'letters in a number');
  assert.equal(wasEdited({ value: 'x' }), true, 'a field that cannot say what it was');
});
