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
        const result = await pool.query(`
            SELECT
                version() AS postgres_version,
                pg_advisory_xact_lock(1, 1) IS NULL AS lock_function_available
        `);
        console.log(result.rows[0].postgres_version);
        console.log('Advisory lock function checked.');
    } catch (error) {
        console.error('Check failed:', error.message);
        process.exitCode = 1;
    } finally {
        await pool.end();
    }
})();
