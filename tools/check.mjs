import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

async function walk(dir) {
  for(const e of await fs.readdir(dir,{withFileTypes:true})) {
    const file=path.join(dir,e.name);if(e.isDirectory())await walk(file);
    else if(file.endsWith('.mjs'))await new Promise((resolve,reject)=>{
      const p=spawn(process.execPath,['--check',file],{stdio:'inherit',windowsHide:true});const timer=setTimeout(()=>p.kill(),10000);
      p.on('error',reject);p.on('close',code=>{clearTimeout(timer);code===0?resolve():reject(new Error(`syntax check failed: ${file}`));});
    });
  }
}
await walk('plugins');await walk('tests');
