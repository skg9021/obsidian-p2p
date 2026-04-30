import fs from 'fs';
import path from 'path';

const args = process.argv.slice(2);
const cmd = args[0];
const tasksPath = args[1];
const progressPath = args[2];

function getDoneTaskIds(content) {
  const lines = content.split('\n');
  const doneIds = new Set();
  for (const line of lines) {
    const match = line.match(/^\s*-\s*\[x\]\s*.*\s*\(#(\d+)\)/i);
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

if (cmd === 'init-progress') {
  const content = fs.readFileSync(tasksPath, 'utf-8');
  const lines = content.split('\n');
  const out = ['# Progress\n'];
  let currentId = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const headerMatch = line.match(/^(?:##|- \[\s*[x\/\s]\s*\]) (?:Issue #|Slice )(\d+)/i);
    
    if (headerMatch) {
      currentId = headerMatch[1];
      const title = line.replace(/^(?:##|- \[\s*[x\/\s]\s*\])\s*/, '');
      out.push(`- [ ] ${title} (#${currentId})`);
    } else if (currentId && line.match(/^\s{0,3}-\s*\[\s*[x\/\s]\s*\]/)) {
      const subtask = line.replace(/^\s{0,3}-\s*\[\s*[x\/\s]\s*\]\s*/, '');
      out.push(`  - [ ] ${subtask}`);
    } else if (currentId && line.startsWith('---')) {
      currentId = null;
      out.push('');
    }
  }

  fs.writeFileSync(progressPath, out.join('\n'));
  process.exit(0);
}

if (cmd === 'get-next') {
  const progressContent = fs.readFileSync(progressPath, 'utf-8');
  const tasksContent = fs.readFileSync(tasksPath, 'utf-8');
  const lines = progressContent.split('\n');
  const doneIds = getDoneTaskIds(progressContent);
  const specs = getTaskSpecs(tasksContent);
  
  let nextTask = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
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
        let subtasks = [];
        for (let j = i + 1; j < lines.length; j++) {
           const subLine = lines[j];
           if (subLine.match(/^\s*-\s*\[/)) {
               if (subLine.match(/^\s{2,}-\s*\[/)) {
                   subtasks.push(subLine);
               } else {
                   break;
               }
           } else if (subLine.trim() !== '') {
               if (!subLine.match(/^\s*$/)) break;
           }
        }
        
        nextTask = { name, id, spec, subtasks: subtasks.join('\n') };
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
  const taskId = args[3];
  const content = fs.readFileSync(progressPath, 'utf-8');
  const lines = content.split('\n');
  
  const isDone = lines.some(line => line.match(/^\s*-\s*\[x\]/i) && line.includes(`(#${taskId})`));
  if (isDone) {
    process.exit(0);
  } else {
    process.exit(1);
  }
}
