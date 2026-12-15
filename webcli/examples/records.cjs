'use strict';
let text = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { text += chunk; });
process.stdin.on('end', () => {
  const { argv } = JSON.parse(text);
  if (argv[0] !== 'records' || argv[1] !== 'list') process.exit(1);
  const projectId = argv.find(arg => arg.startsWith('--project-id=')).slice('--project-id='.length);
  console.log(JSON.stringify({ records: [{ projectId }] }));
});
