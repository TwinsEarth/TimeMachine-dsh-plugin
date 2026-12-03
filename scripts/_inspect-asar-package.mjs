import fs from 'node:fs';
const file = process.argv[2];
const b = fs.readFileSync(file);
const headerSize = b.readUInt32LE(4);
const jsonSize = b.readUInt32LE(12);
const json = JSON.parse(b.subarray(16, 16 + jsonSize).toString('utf8'));
function walk(node, prefix = '') {
  if (node.files) {
    for (const [name, child] of Object.entries(node.files)) walk(child, prefix + '/' + name);
  } else if (prefix === '/package.json') {
    const data = b.subarray(8 + headerSize + Number(node.offset), 8 + headerSize + Number(node.offset) + node.size);
    console.log(data.toString('utf8'));
  }
}
walk(json);
