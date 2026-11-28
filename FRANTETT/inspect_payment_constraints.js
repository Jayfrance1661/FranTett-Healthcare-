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
        console.log('\n--- PAYMENT TABLE COLUMNS ---');
        const columns = await pool.query(`
            SELECT column_name, data_type, is_nullable
            FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'payments'
            ORDER BY ordinal_position
        `);
        console.table(columns.rows);

        console.log('\n--- PAYMENT TABLE CONSTRAINTS ---');
        const constraints = await pool.query(`
            SELECT conname, contype, pg_get_constraintdef(oid) AS definition
            FROM pg_constraint
            WHERE conrelid = 'public.payments'::regclass
            ORDER BY conname
        `);
        console.table(constraints.rows);

        console.log('\n--- EXISTING APPOINTMENT PAYMENT COUNTS ---');
        const duplicates = await pool.query(`
            SELECT appointment_id, status, COUNT(*) AS payment_count
            FROM payments
            WHERE appointment_id IS NOT NULL
            GROUP BY appointment_id, status
            HAVING COUNT(*) > 1
            ORDER BY appointment_id, status
        `);
        console.table(duplicates.rows);
    } catch (error) {
        console.error('Inspection failed:', error.message);
        process.exitCode = 1;
    } finally {
        await pool.end();
    }
})();
