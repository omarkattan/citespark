import {pool} from '../src/db/index.js';
import {collectPeriod} from '../src/research/collect.js';
try {await collectPeriod(pool,Number(process.argv[2]));}finally{await pool.end();}
