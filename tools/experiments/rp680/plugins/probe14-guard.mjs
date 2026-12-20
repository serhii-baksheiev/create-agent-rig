let d = '';
process.stdin.on('data', (c) => (d += c));
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ decision: 'allow', saw: d.length }));
});
