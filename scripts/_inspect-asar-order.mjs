import fs from 'node:fs';
const file = process.argv[2];
const b = fs.readFileSync(file);
const headerSize = b.readUInt32LE(4);
const jsonSize = b.readUInt32LE(12);
const json = JSON.parse(b.subarray(16, 16 + jsonSize).toString('utf8'));
let files = [];
function walk(node, prefix = '') {
  if (node.files) for (const [name, child] of Object.entries(node.files)) walk(child, prefix + '/' + name);
  else files.push({ path: prefix, ...node });
}
walk(json);
const packed = files.filter(f => !f.unpacked).sort((a,b)=>Number(a.offset)-Number(b.offset));
console.log('packed', packed.length);
console.log(packed.slice(-10).map(f=>({path:f.path,offset:f.offset,size:f.size})));
