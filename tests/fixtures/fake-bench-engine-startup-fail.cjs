'use strict';

process.on('message', message => {
  if (message?.command === 'start') {
    process.stderr.write('fake startup failure\n');
    process.exit(7);
  }
});
