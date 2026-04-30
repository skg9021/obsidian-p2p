import fs from 'fs';
import path from 'path';

const args = process.argv.slice(2);
const cmd = args[0];
const tasksPath = args[1];

function getDoneTaskIds(content) {
  const lines = content.split('\n');
  const doneIds = new Set();
  for (const line of lines) {
    const match = line.match(/^\s*-\s*\[x\]\s*.*\s*\(#(\d+)\)/);
    if (match) {
      doneIds.add(match[1]);
    }
  }
  return doneIds;
}

function getTaskSpecs(content) {
  const lines = content.split('\n');
  const specs = {};
  let currentId = null;
  let currentBlock = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const headerMatch = line.match(/^## (?:Issue #|Slice )(\d+)/i);
    if (headerMatch) {
      if (currentId) specs[currentId] = currentBlock.join('\n');
      currentId = headerMatch[1];
      currentBlock = [line];
    } else if (currentId) {
      if (line.startsWith('---')) {
        specs[currentId] = currentBlock.join('\n');
        currentId = null;
        currentBlock = [];
      } else {
        currentBlock.push(line);
      }
    }
  }
  if (currentId) specs[currentId] = currentBlock.join('\n');
  return specs;
}

if (cmd === 'get-next') {
  const content = fs.readFileSync(tasksPath, 'utf-8');
  const lines = content.split('\n');
  const doneIds = getDoneTaskIds(content);
  const specs = getTaskSpecs(content);
  
  let nextTask = null;
  for (const line of lines) {
    const match = line.match(/^\s*-\s*\[\s*[ \/]\s*\]\s*(.*)\s*\(#(\d+)\)/);
    if (match) {
      const id = match[2];
      const name = match[1].trim();
      const spec = specs[id] || "";
      
      // Parse dependencies
      const depMatch = spec.match(/### Blocked by\s*([\s\S]*?)(?=###|$|---)/);
      let blocked = false;
      if (depMatch) {
        const depsText = depMatch[1];
        const deps = [...depsText.matchAll(/(?:#|Slice\s+)(\d+)/gi)].map(m => m[1]);
        for (const depId of deps) {
          if (!doneIds.has(depId)) {
            blocked = true;
            break;
          }
        }
      }

      if (!blocked) {
        nextTask = { name, id, spec };
        break;
      }
    }
  }

  if (!nextTask) {
    process.exit(1);
  }

  console.log(JSON.stringify(nextTask));
}

if (cmd === 'verify') {
  const taskId = args[2];
  const content = fs.readFileSync(tasksPath, 'utf-8');
  const lines = content.split('\n');
  
  const isDone = lines.some(line => line.includes(`[x]`) && line.includes(`(#${taskId})`));
  if (isDone) {
    process.exit(0);
  } else {
    process.exit(1);
  }
}
