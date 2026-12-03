import fs from 'node:fs';
const file = process.argv[2];
const b = fs.readFileSync(file);
const headerSize = b.readUInt32LE(4);
const jsonSize = b.readUInt32LE(12);
const json = JSON.parse(b.subarray(16, 16 + jsonSize).toString('utf8'));
console.log({ headerSize, jsonSize, dataStart: 8 + headerSize, total: b.length });
console.log(JSON.stringify(json.files.lib.files['main.js']));
console.log(Object.keys(json.files));
