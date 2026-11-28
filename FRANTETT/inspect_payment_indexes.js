require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    database: process.env.DB_NAME,
    password: process.env.DB_PASSWORD,
    port: Number(process.env.DB_PORT)
});

(async () => {
    try {
        const result = await pool.query(
            'SELECT indexname, indexdef FROM pg_indexes WHERE tablename = $1 ORDER BY indexname',
            ['payments']
        );
        console.table(result.rows);
    } catch (error) {
        console.error('Inspection failed:', error.message);
        process.exitCode = 1;
    } finally {
        await pool.end();
    }
})();
