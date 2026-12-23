const fs = require('node:fs');

// Both processes use the same control envelope. The temporary file lives in the
// destination directory, so rename is an atomic replacement on the same filesystem.
function writeControl(file, data) {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(data));
  fs.renameSync(temporary, file);
}

// watchFile can observe a missing or partially written control file. Ignore that
// poll and wait for the next complete, newer sequence instead of killing the CLI.
function readControl(file, controlSeq) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || !Number.isSafeInteger(data.sequence) || data.sequence <= controlSeq) return undefined;
    return data;
  } catch {
    return undefined;
  }
}

module.exports = { writeControl, readControl };
