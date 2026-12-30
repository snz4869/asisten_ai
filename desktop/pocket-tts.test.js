const test = require('node:test');
const assert = require('node:assert/strict');
const { SentencePieceTokenizer } = require('./pocket-tts');

test('SentencePieceTokenizer rejects a malformed length field without hanging', () => {
  const bytes = new Uint8Array([0x0a, 0xff, 0xff, 0xff, 0x7f, 0x41]);
  const started = Date.now();
  assert.throws(() => SentencePieceTokenizer.fromBytes(bytes), /Tokenizer\.model tidak valid/);
  assert.ok(Date.now() - started < 500);
});

test('SentencePieceTokenizer rejects a truncated varint', () => {
  assert.throws(() => SentencePieceTokenizer.fromBytes(new Uint8Array([0x0a, 0x80])), /Tokenizer\.model tidak valid/);
});

test('SentencePieceTokenizer still parses a valid piece', () => {
  const piece = Buffer.from('\u2581halo', 'utf8');
  const score = Buffer.from(new Float32Array([-1.5]).buffer);
  const inner = Buffer.concat([Buffer.from([0x0a, piece.length]), piece, Buffer.from([0x15]), score]);
  const bytes = new Uint8Array(Buffer.concat([Buffer.from([0x0a, inner.length]), inner]));
  const tok = SentencePieceTokenizer.fromBytes(bytes);
  assert.equal(tok.idToPiece[0], '\u2581halo');
  assert.equal(tok.scores[0], -1.5);
});
