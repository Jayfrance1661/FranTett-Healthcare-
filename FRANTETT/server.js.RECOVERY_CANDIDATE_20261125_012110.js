const cors = require("cors");
const express = require("express");
const https = require("https");
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const nodemailer = require("nodemailer");
const { AccessToken } = require("livekit-server-sdk");
const Stripe = require("stripe");
const countryList = require("country-list");
const multer = require("multer");
require("dotenv").config();

// Normalize explicit country-of-residence names; never infer residence.
function normalizeCountryOfResidence(value) {
    if (typeof value !== "string" || !value.trim()) {
        return null;
    }

    const input = value.trim().toLocaleLowerCase("en");
    const aliases = new Map([
        ["united states", "United States of America (the)"],
        ["us", "United States of America (the)"],
        ["usa", "United States of America (the)"],
        ["united kingdom", "United Kingdom of Great Britain and Northern Ireland (the)"],
        ["uk", "United Kingdom of Great Britain and Northern Ireland (the)"],
        ["great britain", "United Kingdom of Great Britain and Northern Ireland (the)"]
    ]);

    const alias = aliases.get(input);
    if (alias) {
        return countryList.getNames().includes(alias) ? alias : null;
    }

    return countryList.getNames().find(
        name => name.toLocaleLowerCase("en") === input
    ) || null;
}

// ==========================================
// STRIPE PAYMENT CONFIGURATION
// ==========================================
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// ==========================================
// MTN MOMO PAYMENT CONFIGURATION
// ==========================================
const MTN_BASE_URL =
    process.env.MTN_BASE_URL || "https://sandbox.momodeveloper.mtn.com";

const MTN_TARGET_ENVIRONMENT =
    process.env.MTN_TARGET_ENVIRONMENT || "sandbox";

const MTN_REQUEST_CURRENCY =
    MTN_TARGET_ENVIRONMENT === "sandbox" ? "EUR" : "GHS";

const MTN_IS_SANDBOX =
    String(MTN_TARGET_ENVIRONMENT).trim().toLowerCase() === "sandbox" &&
    new URL(MTN_BASE_URL).hostname.toLowerCase() === "sandbox.momodeveloper.mtn.com";

const MTN_SANDBOX_SETTLEMENT_ENABLED =
    process.env.FRANTETT_ENVIRONMENT === "preproduction" &&
    process.env.MTN_ALLOW_SANDBOX_SETTLEMENT === "true" &&
    MTN_IS_SANDBOX;

const MTN_SUBSCRIPTION_KEY =
    process.env.MTN_SUBSCRIPTION_KEY;

const MTN_API_USER =
    process.env.MTN_API_USER;

const MTN_API_KEY =
    process.env.MTN_API_KEY;

const MTN_CALLBACK_SECRET = process.env.MTN_CALLBACK_SECRET;

if (!MTN_CALLBACK_SECRET || !/^[a-f0-9]{64}$/i.test(MTN_CALLBACK_SECRET)) {
    throw new Error("MTN_CALLBACK_SECRET must be configured as a 64-character hexadecimal secret.");
}

function createMtnCallbackHash(referenceId) {
    return crypto
        .createHmac("sha256", MTN_CALLBACK_SECRET)
        .update(referenceId)
        .digest("hex");
}

function isValidMtnCallbackHash(referenceId, suppliedHash) {
    const supplied = String(suppliedHash || "").trim();

    if (!/^[a-f0-9]{64}$/i.test(supplied)) {
        return false;
    }

    const expectedBuffer = Buffer.from(
        createMtnCallbackHash(referenceId),
        "hex"
    );
    const suppliedBuffer = Buffer.from(supplied, "hex");

    return crypto.timingSafeEqual(expectedBuffer, suppliedBuffer);
}


// ==========================================
// MTN MOMO ACCESS TOKEN
// ==========================================
const MTN_REQUEST_TIMEOUT_MS = 30000;
async function logMtnProviderError(context, response) {
    let providerCode = "unavailable";

    try {
        const responseText = await response.text();

        if (responseText.length > 0 && responseText.length <= 16384) {
            const data = JSON.parse(responseText);
            const nestedError =
                data && typeof data.error === "object"
                    ? data.error
                    : null;

            const candidates = [
                data?.code,
                data?.errorCode,
                data?.statusCode,
                nestedError?.code
            ];

            const safeCode = candidates.find(
                value =>
                    typeof value === "string" &&
                    /^[A-Za-z0-9_.-]{1,80}$/.test(value)
            );

            if (safeCode) {
                providerCode = safeCode;
            }
        }
    } catch {
        // Do not expose raw or unparseable provider response content.
    }

    console.error(
        `${context} HTTP status: ${response.status}; provider code: ${providerCode}`
    );
}

async function getMtnAccessToken() {

    if (!MTN_SUBSCRIPTION_KEY || !MTN_API_USER || !MTN_API_KEY) {
        throw new Error(
            "MTN MoMo configuration is incomplete."
        );
    }

    const credentials = Buffer
        .from(`${MTN_API_USER}:${MTN_API_KEY}`)
        .toString("base64");

    const response = await fetch(
        `${MTN_BASE_URL}/collection/token/`,
        {
            signal: AbortSignal.timeout(MTN_REQUEST_TIMEOUT_MS),
            method: "POST",

            headers: {
                "Authorization": `Basic ${credentials}`,
                "Ocp-Apim-Subscription-Key": MTN_SUBSCRIPTION_KEY,
                "Content-Type": "application/x-www-form-urlencoded"
            },

            body: ""
        }
    );

    if (!response.ok) {



        throw new Error(
            `MTN access token request failed with HTTP ${response.status}.`
        );
    }

    const data = await response.json();

    if (!data.access_token) {
        throw new Error(
            "MTN access token was not returned."
        );
    }

    return data.access_token;
}

const app = express();

if (process.env.NODE_ENV === "production") {
    app.set("trust proxy", 1);
}


app.use(
    cors({
        origin: [
            "http://localhost:5500",
            "http://127.0.0.1:5500",
            "http://10.0.0.63:5500"
        ],
        credentials: true
    })
);

// Stripe webhook must receive the raw request body
app.use(
    "/api/payments/stripe/webhook",
    express.raw({ type: "application/json" })
);

app.use(express.json());

// Serve all files inside the pages folder
app.use((req, res, next) => {
    let requestedFile;

    try {
        requestedFile = path.basename(decodeURIComponent(req.path || ""));
    } catch {
        return res.status(400).send("Bad request");
    }

    const isBackupFile =
        /(?:^|[._-])(?:backup|bak|old|orig|before)\d*(?:[._-]|$)/i.test(requestedFile);

    if (isBackupFile) {
        return res.status(404).send("Not found");
    }

    next();
});
app.use(express.static(path.join(__dirname, "pages")));
app.get(["/","/index.html"], (req, res) => {
    res.sendFile(path.join(__dirname, "index.html"));
});

const PORT = Number(process.env.PORT || 3000);

// ==========================================
// FRANTETT PATIENT DOCUMENT STORAGE
// ==========================================
// FRANTETT-PATIENT-DOCUMENT-STORAGE-V1

const patientDocumentsDirectory =
    path.join(__dirname, "private", "patient-documents");

if (!fs.existsSync(patientDocumentsDirectory)) {
    fs.mkdirSync(patientDocumentsDirectory, {
        recursive: true
    });
}

const patientDocumentStorage =
    multer.diskStorage({
        destination: (req, file, cb) => {
            cb(null, patientDocumentsDirectory);
        },

        filename: (req, file, cb) => {
            const extension =
                path.extname(file.originalname).toLowerCase();

            const uniqueName =
                crypto.randomBytes(24).toString("hex") +
                extension;

            cb(null, uniqueName);
        }
    });

const patientDocumentUpload =
    multer({
        storage: patientDocumentStorage,
        limits: {
            fileSize: 10 * 1024 * 1024
        },
        fileFilter: (req, file, cb) => {
            const allowedTypes = [
                "application/pdf",
                "image/jpeg",
                "image/png",
                "image/webp",
                "application/msword",
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            ];

            if (!allowedTypes.includes(file.mimetype)) {
                return cb(
                    new Error(
                        "Unsupported document type."
                    )
                );
            }

            cb(null, true);
        }
    });
// ==========================================
// JWT SECRET
// ==========================================

const JWT_SECRET = process.env.JWT_SECRET;

if (!JWT_SECRET) {
    console.error("ERROR: JWT_SECRET is missing from .env");
    process.exit(1);
}



// ==========================================
// VIDEO CONSULTATION MEETING ROOM GENERATOR
// ==========================================

function generateMeetingRoom() {
    return "frantett-" + crypto.randomBytes(16).toString("hex");
}


// ==========================================
// POSTGRESQL CONNECTION
// ==========================================

const pool = new Pool(
    process.env.DATABASE_URL
        ? {
            connectionString: process.env.DATABASE_URL
        }
        : {
            user: process.env.DB_USER,
            host: process.env.DB_HOST,
            database: process.env.DB_NAME,
            password: process.env.DB_PASSWORD,
            port: Number(process.env.DB_PORT)
        }
);

// ==========================================
// TEST POSTGRESQL CONNECTION
// ==========================================

pool.connect()
    .then(client => {
        console.log("Connected to PostgreSQL successfully!");
        client.release();
    })
    .catch(error => {
        console.error("PostgreSQL connection error:", error);
    });

// ==========================================
// HOME PAGE
// ==========================================

app.get("/", (req, res) => {
    res.send("Welcome to FranTett Healthcare Backend!");
});

// ==========================================
// STAFF LOGIN
// ==========================================

app.post("/api/login", async (req, res) => {

    try {

        const {
            email,
            password
        } = req.body;

        if (!email || !password) {

            return res.status(400).json({
                message: "Email and password are required"
            });

        }

        const result = await pool.query(
            `SELECT
                id,
                email,
                password,
                role,
                full_name,
                phone,
                status
             FROM users
             WHERE LOWER(email) = LOWER($1)`,
            [email.trim()]
        );

        if (result.rows.length === 0) {

            return res.status(401).json({
                message: "Invalid email or password"
            });

        }

        const user = result.rows[0];

        // ==========================================
        // CHECK ACCOUNT STATUS
        // ==========================================

        if (user.status !== "Active") {

            return res.status(403).json({
                message: "Your account is not active. Please contact an administrator."
            });

        }

        // ==========================================
        // CHECK PASSWORD
        // ==========================================

        const storedPassword =
            user.password ||
            user.password_hash;

        if (!storedPassword) {

            return res.status(500).json({
                message: "Password field not found for this user"
            });

        }

        const passwordMatch =
            await bcrypt.compare(
                password,
                storedPassword
            );

        if (!passwordMatch) {

            return res.status(401).json({
                message: "Invalid email or password"
            });

        }

        // ==========================================
        // USER ROLE
        // ==========================================

        const role =
            user.role || "Staff";

        const isAdmin =
            role === "Admin";

        // ==========================================
        // USER NAME
        // ==========================================

        const fullName =
            user.full_name ||
            user.email.split("@")[0];

        // ==========================================
        // CREATE JWT
        // ==========================================

        const token = jwt.sign(
            {
                id: user.id,
                email: user.email,
                role: role,
                full_name: fullName,
                isAdmin: isAdmin
            },
            JWT_SECRET,
            {
                expiresIn: "2h"
            }
        );

        // ==========================================
        // LOGIN RESPONSE
        // ==========================================

        res.json({

            message: "Login successful",

            token: token,

            user: {
                id: user.id,
                email: user.email,
                full_name: fullName,
                role: role,
                phone: user.phone,
                status: user.status,
                isAdmin: isAdmin
            }

        });

    } catch (error) {

        console.error("Login error:", error);

        res.status(500).json({
            message: "Login failed"
        });

    }

});

// ==========================================

// ==========================================
// STAFF REGISTRATION REQUEST
// ==========================================

app.post("/api/staff/register", async (req, res) => {

    try {

        const {
            full_name,
            email,
            phone,
            role,
            password
        } = req.body;


        // Validate required fields
        if (
            !full_name ||
            !email ||
            !role ||
            !password
        ) {

            return res.status(400).json({
                message:
                    "Full name, email, role and password are required."
            });

        }


        // Validate requested staff role
        const normalizedRole =
            role.trim().toLowerCase();

        const allowedRegistrationRoles = [
            "staff",
            "nurse",
            "doctor",
            "reception",
            "receptionist"
        ];

        if (
            !allowedRegistrationRoles.includes(
                normalizedRole
            )
        ) {
            return res.status(400).json({
                message:
                    "Invalid staff registration role."
            });
        }

        // Validate password
        if (password.length < 6) {

            return res.status(400).json({
                message:
                    "Password must be at least 6 characters."
            });

        }


        const normalizedEmail =
            email.trim().toLowerCase();


        // Check existing staff account
        const existingUser =
            await pool.query(
                "SELECT id FROM users WHERE LOWER(email) = $1",
                [normalizedEmail]
            );


        if (existingUser.rows.length > 0) {

            return res.status(409).json({
                message:
                    "A staff account with this email already exists."
            });

        }


        // Check existing registration request
        const existingRequest =
            await pool.query(
                `SELECT id, status
                 FROM staff_registration_requests
                 WHERE LOWER(email) = $1`,
                [normalizedEmail]
            );


        if (existingRequest.rows.length > 0) {

            const request =
                existingRequest.rows[0];


            if (request.status === "Pending") {

                return res.status(409).json({
                    message:
                        "A registration request for this email is already pending approval."
                });

            }


            if (request.status === "Approved") {

                return res.status(409).json({
                    message:
                        "This staff registration has already been approved."
                });

            }


            // Rejected request can be submitted again.
            await pool.query(
                `DELETE FROM staff_registration_requests
                 WHERE id = $1`,
                [request.id]
            );

        }


        // Hash password before storing it
        const hashedPassword =
            await bcrypt.hash(password, 12);


        // Create pending registration
        await pool.query(
            `INSERT INTO staff_registration_requests
            (
                full_name,
                email,
                phone,
                role,
                password,
                status
            )
            VALUES
            ($1, $2, $3, $4, $5, 'Pending')`,
            [
                full_name.trim(),
                normalizedEmail,
                phone ? phone.trim() : null,
                role.trim(),
                hashedPassword
            ]
        );


        res.status(201).json({

            message:
                "Registration submitted successfully. Your account is awaiting administrator approval."

        });


    } catch (error) {

        console.error(
            "Staff registration error:",
            error
        );


        res.status(500).json({

            message:
                "Unable to submit staff registration."

        });

    }

});


// ==========================================
// PATIENT REGISTRATION
// ==========================================
// ==========================================


// ==========================================
// STAFF REGISTRATION APPROVAL MANAGEMENT
// ADMIN ONLY
// ==========================================

// GET ALL STAFF REGISTRATION REQUESTS

app.get(
    "/api/staff/registration-requests",
    authenticateToken,
    requireAdmin,
    async (req, res) => {

        try {

            const result = await pool.query(`
                SELECT
                    id,
                    full_name,
                    email,
                    phone,
                    role,
                    status,
                    created_at,
                    reviewed_at
                FROM staff_registration_requests
                ORDER BY created_at DESC
            `);

            res.json(result.rows);

        } catch (error) {

            console.error(
                "Get staff registration requests error:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to load staff registration requests."
            });

        }

    }
);


// APPROVE STAFF REGISTRATION REQUEST

app.put(
    "/api/staff/registration-requests/:id/approve",
    authenticateToken,
    requireAdmin,
    async (req, res) => {

        const requestId =
            parseInt(req.params.id, 10);

        if (isNaN(requestId)) {

            return res.status(400).json({
                message:
                    "Invalid registration request ID."
            });

        }

        const client = await pool.connect();

        try {

            // ----------------------------------
            await client.query("BEGIN");

            const requestResult =
                await client.query(
                    `
                    SELECT *
                    FROM staff_registration_requests
                    WHERE id = $1
                    FOR UPDATE
                    `,
                    [requestId]
                );

            if (requestResult.rows.length === 0) {

                await client.query("ROLLBACK");

                return res.status(404).json({
                    message:
                        "Registration request not found."
                });

            }

            const request =
                requestResult.rows[0];

            if (request.status !== "Pending") {

                await client.query("ROLLBACK");

                return res.status(400).json({
                    message:
                        `This request has already been ${request.status.toLowerCase()}.`
                });

            }

            const existingUser =
                await client.query(
                    `
                    SELECT id
                    FROM users
                    WHERE LOWER(email) = LOWER($1)
                    `,
                    [request.email]
                );

            if (existingUser.rows.length > 0) {

                await client.query("ROLLBACK");

                return res.status(409).json({
                    message:
                        "A staff account with this email already exists."
                });

            }

            const newUserResult =
                await client.query(
                    `
                    INSERT INTO users
                        (email, password, role, full_name, phone)
                    VALUES
                        ($1, $2, $3, $4, $5)
                    RETURNING id
                    `,
                    [
                        request.email.toLowerCase(),
                        request.password,
                        request.role,
                        request.full_name,
                        request.phone
                    ]
                );

            const newUserId =
                newUserResult.rows[0].id;

            // ----------------------------------
            // DOCTOR ACCOUNT ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¾ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ DOCTOR PROFILE
            // ----------------------------------
            if (
                String(request.role).trim().toLowerCase() ===
                "doctor"
            ) {

                await client.query(
                    `
                    INSERT INTO doctors
                        (
                            name,
                            email,
                            phone,
                            user_id,
                            status
                        )
                    VALUES
                        ($1, $2, $3, $4, 'Active')
                    `,
                    [
                        request.full_name,
                        request.email.toLowerCase(),
                        request.phone,
                        newUserId
                    ]
                );

            }

            await client.query(
                `
                UPDATE staff_registration_requests
                SET
                    status = 'Approved',
                    reviewed_at = CURRENT_TIMESTAMP
                WHERE id = $1
                `,
                [requestId]
            );

            await client.query("COMMIT");

            res.json({
                message:
                    "Staff registration approved successfully."
            });

        } catch (error) {

            await client.query("ROLLBACK");

            console.error(
                "Approve staff registration error:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to approve staff registration."
            });

        } finally {

            client.release();

        }

    }
);


// REJECT STAFF REGISTRATION REQUEST

app.put(
    "/api/staff/registration-requests/:id/reject",
    authenticateToken,
    requireAdmin,
    async (req, res) => {

        const requestId =
            parseInt(req.params.id, 10);

        if (isNaN(requestId)) {

            return res.status(400).json({
                message:
                    "Invalid registration request ID."
            });

        }

        try {

            const result = await pool.query(
                `
                UPDATE staff_registration_requests
                SET
                    status = 'Rejected',
                    reviewed_at = CURRENT_TIMESTAMP
                WHERE id = $1
                  AND status = 'Pending'
                RETURNING
                    id,
                    full_name,
                    email,
                    role,
                    status,
                    reviewed_at
                `,
                [requestId]
            );

            if (result.rows.length === 0) {

                return res.status(404).json({
                    message:
                        "Pending registration request not found."
                });

            }

            res.json({
                message:
                    "Staff registration rejected successfully.",
                request: result.rows[0]
            });

        } catch (error) {

            console.error(
                "Reject staff registration error:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to reject staff registration."
            });

        }

    }
);

app.post("/api/patient/register", async (req, res) => {

    try {

        const {
            first_name,
            last_name,
            email,
            phone,
            date_of_birth,
            gender,
            address,
            country_of_residence,
            password
        } = req.body;

        if (
            !first_name ||
            !last_name ||
            !email ||
            !password ||
            typeof country_of_residence !== "string" ||
            !country_of_residence.trim()
        ) {

            return res.status(400).json({
                message:
                    "First name, last name, email, password and country of residence are required."
            });

        }

        if (password.length < 6) {

            return res.status(400).json({
                message:
                    "Password must be at least 6 characters."
            });

        }

        const normalizedEmail =
            email.trim().toLowerCase();

        const normalizedCountryOfResidence =
            normalizeCountryOfResidence(country_of_residence);

        if (!normalizedCountryOfResidence) {
            return res.status(400).json({
                message:
                    "Please enter a recognized country name for your country of residence."
            });
        }

        // Check whether this email already has an account
        const existingAccount =
            await pool.query(
                `
                SELECT id
                FROM patient_accounts
                WHERE LOWER(email) = LOWER($1)
                LIMIT 1
                `,
                [normalizedEmail]
            );

        if (existingAccount.rows.length > 0) {

            return res.status(409).json({
                message:
                    "An account with this email already exists."
            });

        }

        // Check whether this email already belongs
        // to an existing patient record
        const existingPatient =
            await pool.query(
                `
                SELECT *
                FROM patients
                WHERE LOWER(email) = LOWER($1)
                LIMIT 1
                `,
                [normalizedEmail]
            );

        let patient;

        if (existingPatient.rows.length > 0) {

            patient =
                existingPatient.rows[0];

            // Save the explicitly entered country only
            // when this existing patient has no country recorded.
            if (
                !patient.country_of_residence ||
                !patient.country_of_residence.trim()
            ) {
                const countryUpdate =
                    await pool.query(
                        `
                        UPDATE patients
                        SET country_of_residence = $1
                        WHERE id = $2
                          AND (
                              country_of_residence IS NULL
                              OR TRIM(country_of_residence) = ''
                          )
                        RETURNING *
                        `,
                        [
                            normalizedCountryOfResidence,
                            patient.id
                        ]
                    );

                if (countryUpdate.rows.length > 0) {
                    patient = countryUpdate.rows[0];
                }
            }

        } else {

            const patientResult =
                await pool.query(
                    `
                    INSERT INTO patients
                    (
                        first_name,
                        last_name,
                        email,
                        phone,
                        date_of_birth,
                        gender,
                        address,
                        country_of_residence
                    )
                    VALUES
                    ($1, $2, $3, $4, $5, $6, $7, $8)
                    RETURNING *
                    `,
                    [
                        first_name.trim(),
                        last_name.trim(),
                        normalizedEmail,
                        phone?.trim() || null,
                        date_of_birth || null,
                        gender || null,
                        address?.trim() || null,
                        normalizedCountryOfResidence
                    ]
                );

            patient =
                patientResult.rows[0];

        }

        // Hash password
        const hashedPassword =
            await bcrypt.hash(password, 12);

        // Create patient account
        await pool.query(
            `
            INSERT INTO patient_accounts
            (
                patient_id,
                email,
                password
            )
            VALUES
            ($1, $2, $3)
            `,
            [
                patient.id,
                normalizedEmail,
                hashedPassword
            ]
        );

        // Create patient JWT
        const token =
            jwt.sign(
                {
                    id: patient.id,
                    account_type: "patient",
                    email: normalizedEmail
                },
                JWT_SECRET,
                {
                    expiresIn: "2h"
                }
            );

        res.status(201).json({

            message:
                "Patient account created successfully.",

            token,

            patient: {
                id: patient.id,
                first_name: patient.first_name,
                last_name: patient.last_name,
                email: patient.email
            }

        });

    } catch (error) {

        console.error(
            "Patient registration error:",
            error
        );

        res.status(500).json({
            message:
                "Unable to create patient account."
        });

    }

});

// ==========================================
// PATIENT LOGIN
// ==========================================

app.post("/api/patient/login", async (req, res) => {

    try {

        const {
            email,
            password
        } = req.body;

        if (!email || !password) {

            return res.status(400).json({
                message:
                    "Email and password are required."
            });

        }

        const normalizedEmail =
            email.trim().toLowerCase();

        const result =
            await pool.query(
                `
                SELECT
                    pa.id AS account_id,
                    pa.patient_id,
                    pa.email,
                    pa.password,
                    p.first_name,
                    p.last_name

                FROM patient_accounts pa

                INNER JOIN patients p
                    ON pa.patient_id = p.id

                WHERE LOWER(pa.email) = LOWER($1)

                LIMIT 1
                `,
                [normalizedEmail]
            );

        if (result.rows.length === 0) {

            return res.status(401).json({
                message:
                    "Invalid email or password."
            });

        }

        const account =
            result.rows[0];

        const passwordMatch =
            await bcrypt.compare(
                password,
                account.password
            );

        if (!passwordMatch) {

            return res.status(401).json({
                message:
                    "Invalid email or password."
            });

        }

        const token =
            jwt.sign(
                {
                    id: account.patient_id,
                    account_id: account.account_id,
                    account_type: "patient",
                    email: account.email
                },
                JWT_SECRET,
                {
                    expiresIn: "2h"
                }
            );

        res.json({

            message:
                "Patient login successful.",

            token,

            patient: {
                id: account.patient_id,
                first_name: account.first_name,
                last_name: account.last_name,
                email: account.email
            }

        });

    } catch (error) {

        console.error(
            "Patient login error:",
            error
        );

        res.status(500).json({
            message:
                "Patient login failed."
        });

    }

});

app.get(
    "/api/patient/dashboard",
    authenticatePatient,
    async (req, res) => {

        try {

            const patientId = req.patient.id;

            console.log("PATIENT DASHBOARD ID:", patientId);

            const result = await pool.query(
                `
                SELECT *
                FROM patients
                WHERE id = $1
                `,
                [patientId]
            );

            if (result.rows.length === 0) {

                return res.status(404).json({
                    message: "Patient not found."
                });

            }

            res.json({
                patient: result.rows[0]
            });

        } catch (error) {

            console.error(
                "Patient dashboard error:",
                error
            );

            res.status(500).json({
                message: "Failed to load dashboard."
            });

        }

    }
);
// ==========================================
// AUTHENTICATION MIDDLEWARE
// ==========================================

function authenticateToken(req, res, next) {

    const authHeader =
        req.headers.authorization;

    const token =
        authHeader &&
        authHeader.split(" ")[1];

    if (!token) {

        return res.status(401).json({
            message: "Authentication required"
        });

    }

    jwt.verify(
        token,
        JWT_SECRET,
        (error, user) => {

            if (error) {

                return res.status(403).json({
                    message: "Invalid or expired token"
                });

            }

            req.user = user;

            next();

        }
    );

}

// ==========================================
// LIVEKIT VIDEO CONSULTATION TOKEN
// ==========================================

app.post(
    "/api/livekit/token",
    authenticateToken,
    (req, res) => {
        return res.status(410).json({
            message: "This endpoint has been retired. Use /api/video/token."
        });
    }
);


// ==========================================
// ADMIN-ONLY ACCESS
// ==========================================


// ==========================================
// ADMIN-ONLY ACCESS
// ==========================================

function requireAdmin(req, res, next) {

    if (!req.user || req.user.isAdmin !== true) {

        return res.status(403).json({
            message: "Administrator access required."
        });

    }
    next();
}



/* ============================================================
   FRANTETT-SECURITY-SETTINGS-API-BEGIN
   Staff email/password security upgrade
   ============================================================ */

const SECURITY_CODE_EXPIRY_MINUTES = 10;
const SECURITY_CODE_MAX_ATTEMPTS = 5;
const SECURITY_CODE_RESEND_SECONDS = 60;

function getSecurityMailTransporter() {

    const host = process.env.SMTP_HOST;
    const port = Number(process.env.SMTP_PORT || 587);
    const secure =
        String(process.env.SMTP_SECURE || "false").toLowerCase() === "true";
    const user = process.env.SMTP_USER;
    const password = process.env.SMTP_PASSWORD;

    if (!host || !user || !password) {
        return null;
    }

    return nodemailer.createTransport({
        host,
        port,
        secure,
        auth: {
            user,
            pass: password
        }
    });
}

function getSecurityMailFrom() {

    return (
        process.env.SMTP_FROM ||
        process.env.SMTP_USER ||
        ""
    );
}

function normalizeSecurityEmail(email) {

    return String(email || "")
        .trim()
        .toLowerCase();
}

function generateSecurityCode() {

    return String(
        crypto.randomInt(100000, 1000000)
    );
}

function hashSecurityCode(code) {

    return crypto
        .createHmac(
            "sha256",
            JWT_SECRET
        )
        .update(String(code))
        .digest("hex");
}

function isValidSecurityEmail(email) {

    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
        normalizeSecurityEmail(email)
    );
}

async function sendSecurityEmail({
    to,
    subject,
    title,
    message,
    code
}) {

    const transporter =
        getSecurityMailTransporter();

    const from =
        getSecurityMailFrom();

    if (!transporter || !from) {

        const error =
            new Error(
                "Security email service is not configured."
            );

        error.code =
            "SMTP_NOT_CONFIGURED";

        throw error;
    }

    const codeSection = code
        ? `
            <div style="
                margin:24px 0;
                padding:20px;
                background:#f0fdf4;
                border:1px solid #bbf7d0;
                border-radius:12px;
                text-align:center;
            ">
                <div style="
                    font-size:12px;
                    color:#166534;
                    text-transform:uppercase;
                    letter-spacing:1px;
                    font-weight:700;
                ">
                    Verification Code
                </div>

                <div style="
                    margin-top:10px;
                    font-size:32px;
                    letter-spacing:8px;
                    font-weight:800;
                    color:#166534;
                ">
                    ${code}
                </div>

                <div style="
                    margin-top:10px;
                    font-size:13px;
                    color:#475569;
                ">
                    This code expires in
                    ${SECURITY_CODE_EXPIRY_MINUTES} minutes.
                </div>
            </div>
        `
        : "";

    const html = `
        <div style="
            font-family:Arial,Helvetica,sans-serif;
            max-width:620px;
            margin:0 auto;
            padding:30px;
            color:#1f2937;
        ">

            <div style="
                padding:22px;
                background:#166534;
                color:white;
                border-radius:14px 14px 0 0;
            ">
                <div style="
                    font-size:24px;
                    font-weight:800;
                ">
                    FranTett Healthcare
                </div>

                <div style="
                    margin-top:5px;
                    opacity:.9;
                    font-size:14px;
                ">
                    Your Health, Our Priority
                </div>
            </div>

            <div style="
                border:1px solid #e5e7eb;
                border-top:0;
                padding:28px;
                border-radius:0 0 14px 14px;
            ">

                <h2 style="
                    margin-top:0;
                    color:#166534;
                ">
                    ${title}
                </h2>

                <p>
                    ${message}
                </p>

                ${codeSection}

                <p style="
                    font-size:13px;
                    color:#64748b;
                    line-height:1.6;
                ">
                    If you did not request this security action,
                    secure your account immediately by signing out
                    and contacting your FranTett Healthcare administrator.
                </p>

                <p style="
                    margin-top:24px;
                    font-size:13px;
                    color:#64748b;
                ">
                    This is an automated security message.
                    Please do not reply to this email.
                </p>

            </div>
        </div>
    `;

    await transporter.sendMail({
        from,
        to,
        subject,
        text:
            `${title}\n\n` +
            `${message}\n\n` +
            (
                code
                    ? `Verification code: ${code}\n` +
                      `Expires in ${SECURITY_CODE_EXPIRY_MINUTES} minutes.\n\n`
                    : ""
            ) +
            `If you did not request this action, secure your account immediately.`,
        html
    });
}

function escapeReceiptHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (character) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
    })[character]);
}

async function sendAppointmentPaymentReceiptEmail(receipt) {
    const transporter = getSecurityMailTransporter();
    const from = getSecurityMailFrom();

    if (!transporter || !from) {
        const error = new Error("Receipt email service is not configured.");
        error.code = "SMTP_NOT_CONFIGURED";
        throw error;
    }

    const to = normalizeSecurityEmail(receipt.email);

    if (!isValidSecurityEmail(to)) {
        throw new Error("Receipt recipient email is invalid.");
    }

    const patientName = String(receipt.patient_name || "Patient");
    const paymentReference = String(
        receipt.transaction_id || `FRANTETT-${receipt.payment_id}`
    );
    const amount = `${receipt.currency} ${receipt.amount}`;
    const appointmentDate = String(receipt.appointment_date || "Not available");
    const appointmentTime = String(receipt.appointment_time || "Not available");
    const doctor = String(receipt.doctor || "Not available");
    const paidAt = receipt.paid_at
        ? new Date(receipt.paid_at).toLocaleString("en-CA")
        : "Not available";

    const safe = {
        patientName: escapeReceiptHtml(patientName),
        paymentReference: escapeReceiptHtml(paymentReference),
        amount: escapeReceiptHtml(amount),
        appointmentDate: escapeReceiptHtml(appointmentDate),
        appointmentTime: escapeReceiptHtml(appointmentTime),
        doctor: escapeReceiptHtml(doctor),
        paidAt: escapeReceiptHtml(paidAt)
    };

    const subject = `FranTett Healthcare payment receipt - ${paymentReference}`;

    const text = [
        "FranTett Healthcare",
        "Your Health, Our Priority",
        "",
        "Payment receipt",
        `Patient: ${patientName}`,
        `Payment reference: ${paymentReference}`,
        `Amount paid: ${amount}`,
        `Payment date: ${paidAt}`,
        "",
        "Appointment details",
        `Doctor: ${doctor}`,
        `Date: ${appointmentDate}`,
        `Time: ${appointmentTime}`,
        "",
        "Thank you for choosing FranTett Healthcare."
    ].join("\n");

    const html = `
        <div style="font-family:Arial,Helvetica,sans-serif;max-width:620px;margin:0 auto;padding:28px;color:#1f2937">
            <div style="padding:22px;background:#166534;color:#fff;border-radius:12px 12px 0 0">
                <h1 style="margin:0;font-size:23px">FranTett Healthcare</h1>
                <p style="margin:6px 0 0">Your Health, Our Priority</p>
            </div>
            <div style="border:1px solid #e5e7eb;border-top:0;padding:26px;border-radius:0 0 12px 12px">
                <h2 style="color:#166534;margin-top:0">Payment receipt</h2>
                <p>Hello ${safe.patientName},</p>
                <p>We have received and verified your payment. Here is your receipt:</p>
                <p><strong>Payment reference:</strong> ${safe.paymentReference}</p>
                <p><strong>Amount paid:</strong> ${safe.amount}</p>
                <p><strong>Payment date:</strong> ${safe.paidAt}</p>
                <hr style="border:0;border-top:1px solid #e5e7eb;margin:22px 0">
                <h3>Appointment details</h3>
                <p><strong>Doctor:</strong> ${safe.doctor}</p>
                <p><strong>Date:</strong> ${safe.appointmentDate}</p>
                <p><strong>Time:</strong> ${safe.appointmentTime}</p>
                <p style="margin-top:24px">Thank you for choosing FranTett Healthcare.</p>
                <p style="font-size:12px;color:#64748b">This is an automated payment receipt. Please do not reply.</p>
            </div>
        </div>
    `;

    return transporter.sendMail({ from, to, subject, text, html });
}
async function processAppointmentPaymentReceiptQueue() {
    if (processAppointmentPaymentReceiptQueue.running) return;
    processAppointmentPaymentReceiptQueue.running = true;

    try {
        // Recover stale claims. Exhausted notifications remain Failed and are not retried.
        await pool.query(`
            UPDATE appointment_payment_notifications
            SET status = 'Failed',
                last_error = CASE
                    WHEN attempt_count >= 5
                    THEN 'Receipt retry limit reached after stale Processing claim'
                    ELSE 'Recovered stale Processing notification'
                END,
                updated_at = CURRENT_TIMESTAMP
            WHERE status = 'Processing'
              AND updated_at < CURRENT_TIMESTAMP - INTERVAL '10 minutes'
        `);

        const client = await pool.connect();
        let notification;

        try {
            await client.query("BEGIN");

            const claim = await client.query(`
                WITH next_notification AS (
                    SELECT n.id
                    FROM appointment_payment_notifications n
                    JOIN payments p
                      ON p.id = n.payment_id
                     AND p.status = 'Paid'
                     AND p.appointment_id = n.appointment_id
                    JOIN appointments a
                      ON a.id = n.appointment_id
                     AND a.patient_id = p.patient_id
                    JOIN patients pt
                      ON pt.id = p.patient_id
                     AND LOWER(TRIM(pt.email)) = LOWER(TRIM(n.recipient_email))
                    WHERE n.notification_type = 'Receipt'
                      AND n.payment_id IS NOT NULL
                      AND n.attempt_count < 5
                      AND (
                          n.status = 'Pending'
                          OR (
                              n.status = 'Failed'
                              AND n.updated_at < CURRENT_TIMESTAMP - INTERVAL '5 minutes'
                          )
                      )
                    ORDER BY n.created_at, n.id
                    LIMIT 1
                    FOR UPDATE OF n SKIP LOCKED
                )
                UPDATE appointment_payment_notifications n
                SET status = 'Processing',
                    attempt_count = n.attempt_count + 1,
                    last_error = NULL,
                    updated_at = CURRENT_TIMESTAMP
                FROM next_notification
                WHERE n.id = next_notification.id
                RETURNING n.id, n.payment_id, n.appointment_id,
                          n.recipient_email, n.attempt_count
            `);

            notification = claim.rows[0] || null;
            await client.query("COMMIT");
        } catch (error) {
            await client.query("ROLLBACK");
            throw error;
        } finally {
            client.release();
        }

        if (!notification) return;

        let row;

        try {
            const result = await pool.query(`
                SELECT
                    p.id AS payment_id,
                    p.patient_id,
                    p.amount,
                    p.currency,
                    p.transaction_id,
                    p.paid_at,
                    a.appointment_date,
                    a.appointment_time,
                    a.doctor,
                    pt.first_name,
                    pt.last_name,
                    pt.email AS patient_email
                FROM payments p
                JOIN appointments a
                  ON a.id = p.appointment_id
                JOIN patients pt
                  ON pt.id = p.patient_id
                WHERE p.id = $1
                  AND p.status = 'Paid'
                  AND p.appointment_id = $2
                  AND a.id = $2
                  AND a.patient_id = p.patient_id
                  AND LOWER(TRIM(pt.email)) = LOWER(TRIM($3))
                LIMIT 1
            `, [
                notification.payment_id,
                notification.appointment_id,
                notification.recipient_email
            ]);

            if (!notification.payment_id || result.rows.length === 0) {
                throw new Error(
                    "Receipt rejected: payment, appointment, patient, or recipient verification failed."
                );
            }

            row = result.rows[0];
            const email = String(row.patient_email || "").trim().toLowerCase();

            if (!isValidSecurityEmail(email)) {
                throw new Error("Receipt rejected: patient email is invalid.");
            }

            await sendAppointmentPaymentReceiptEmail({
                email,
                patient_name: [row.first_name, row.last_name]
                    .filter(Boolean).join(" "),
                payment_id: row.payment_id,
                transaction_id: row.transaction_id,
                amount: row.amount,
                currency: row.currency,
                appointment_date: row.appointment_date,
                appointment_time: row.appointment_time,
                doctor: row.doctor,
                paid_at: row.paid_at
            });
        } catch (error) {
            const safeError = String(error.message || "Receipt delivery failed").slice(0, 1000);

            try {
                await pool.query(`
                    UPDATE appointment_payment_notifications
                    SET status = 'Failed',
                        last_error = $2,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = $1
                      AND status = 'Processing'
                `, [notification.id, safeError]);
            } catch (updateError) {
                console.error("Could not record receipt failure:", updateError.message);
            }

            console.error(
                "Appointment payment receipt failed. Notification:",
                notification.id,
                safeError
            );
            return;
        }

        // Email delivery succeeded. Do not mark Failed and retry if this database update fails.
        try {
            const sentUpdate = await pool.query(`
                UPDATE appointment_payment_notifications
                SET status = 'Sent',
                    sent_at = CURRENT_TIMESTAMP,
                    last_error = NULL,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $1
                  AND status = 'Processing'
            `, [notification.id]);

            if (sentUpdate.rowCount !== 1) {
                console.error(
                    "Receipt email was delivered, but notification status was not updated:",
                    notification.id
                );
                return;
            }

            console.log("Appointment payment receipt sent. Notification:", notification.id);
        } catch (updateError) {
            console.error(
                "Receipt email was delivered, but recording Sent status failed. Manual review required:",
                notification.id,
                updateError.message
            );
        }
    } catch (error) {
        console.error("Receipt queue worker error:", error.message);
    } finally {
        processAppointmentPaymentReceiptQueue.running = false;
    }
}
async function requireDoctorAccount(req, res, next) {

    if (!req.user || !req.user.id) {

        return res.status(401).json({
            message: "Authentication required."
        });

    }

    try {

        const result =
            await pool.query(
                `
                SELECT
                    u.id AS user_id,
                    u.email AS user_email,
                    u.full_name AS user_name,
                    u.phone AS user_phone,
                    u.role AS user_role,
                    u.status AS user_status,

                    d.id AS doctor_id,
                    d.name AS doctor_name,
                    d.email AS doctor_email,
                    d.phone AS doctor_phone,
                    d.specialty,
                    d.license_number,
                    d.status AS doctor_status

                FROM users u

                INNER JOIN doctors d
                    ON d.user_id = u.id

                WHERE u.id = $1

                  AND LOWER(TRIM(u.role)) =
                      'doctor'

                  AND LOWER(TRIM(u.status)) =
                      'active'

                  AND LOWER(TRIM(d.status)) =
                      'active'

                LIMIT 1
                `,
                [req.user.id]
            );

        if (result.rows.length === 0) {

            return res.status(403).json({
                message:
                    "Active Doctor account is not linked to a Doctor profile."
            });

        }

        req.doctorAccount =
            result.rows[0];

        next();

    } catch (error) {

        console.error(
            "Error verifying Doctor account:",
            error
        );

        return res.status(500).json({
            message:
                "Unable to verify Doctor account."
        });

    }

}
/* ============================================================
   DOCTOR -> PATIENT RECORD AUTHORIZATION
   A doctor may access a patient's clinical records only when
   that patient has an appointment assigned to that doctor.
   ============================================================ */

async function requirePrescriptionPatientAccess(req, res, next) {
    try {
        const prescriptionId = parseInt(req.params.id, 10);

        if (isNaN(prescriptionId)) {
            return res.status(400).json({
                error: "Invalid prescription ID"
            });
        }

        const result = await pool.query(
            `
            SELECT patient_id
            FROM prescriptions
            WHERE id = $1
            LIMIT 1
            `,
            [prescriptionId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                error: "Prescription not found"
            });
        }

        const patientId = result.rows[0].patient_id;

        // Staff/admin/nurse users are already authenticated by
        // requireStaffAccount on the protected prescription routes.
        if (req.user.role !== "doctor") {
            req.authorizedPatientId = patientId;
            return next();
        }

        // Doctors must have an active Doctor profile.
        await requireDoctorAccount(req, res, async () => {
            const accessResult = await pool.query(
                `
                SELECT 1
                FROM appointments
                WHERE patient_id = $1
                  AND doctor_id = $2
                LIMIT 1
                `,
                [patientId, req.doctorAccount.doctor_id]
            );

            if (accessResult.rows.length === 0) {
                return res.status(403).json({
                    error: "Access denied: no doctor-patient relationship"
                });
            }

            req.authorizedPatientId = patientId;
            next();
        });
    } catch (error) {
        console.error("Prescription authorization error:", error);

        if (!res.headersSent) {
            return res.status(500).json({
                error: "Internal server error"
            });
        }
    }
}
async function requirePaymentPatientAccess(req, res, next) {
    try {
        let patientId = null;

        // Patient-specific route:
        // /api/payments/patient/:patientId
        if (req.params.patientId) {
            patientId = parseInt(req.params.patientId, 10);
        }

        // Appointment-specific route:
        // /api/payments/appointment/:appointmentId
        if (!patientId && req.params.appointmentId) {
            const appointmentId =
                parseInt(req.params.appointmentId, 10);

            if (isNaN(appointmentId)) {
                return res.status(400).json({
                    error: "Invalid appointment ID"
                });
            }

            const appointmentResult = await pool.query(
                `
                SELECT patient_id
                FROM appointments
                WHERE id = $1
                LIMIT 1
                `,
                [appointmentId]
            );

            if (appointmentResult.rows.length === 0) {
                return res.status(404).json({
                    error: "Appointment not found"
                });
            }

            patientId = appointmentResult.rows[0].patient_id;
        }

        // Consultation-specific route:
        // /api/payments/consultation/:consultationId
        if (!patientId && req.params.consultationId) {
            const consultationId =
                parseInt(req.params.consultationId, 10);

            if (isNaN(consultationId)) {
                return res.status(400).json({
                    error: "Invalid consultation ID"
                });
            }

            const consultationResult = await pool.query(
                `
                SELECT patient_id
                FROM consultations
                WHERE id = $1
                LIMIT 1
                `,
                [consultationId]
            );

            if (consultationResult.rows.length === 0) {
                return res.status(404).json({
                    error: "Consultation not found"
                });
            }

            patientId = consultationResult.rows[0].patient_id;
        }

        // Payment-specific routes:
        // /api/payments/mtn/status/:id
        // and any future payment resource route using /:id
        if (!patientId && req.params.id) {
            const paymentId =
                parseInt(req.params.id, 10);

            if (isNaN(paymentId)) {
                return res.status(400).json({
                    error: "Invalid payment ID"
                });
            }

            const paymentResult = await pool.query(
                `
                SELECT patient_id
                FROM payments
                WHERE id = $1
                LIMIT 1
                `,
                [paymentId]
            );

            if (paymentResult.rows.length === 0) {
                return res.status(404).json({
                    error: "Payment not found"
                });
            }

            patientId = paymentResult.rows[0].patient_id;
        }

        // Payment creation routes supply patient_id in the request body.
        if (!patientId && req.body && req.body.patient_id) {
            patientId =
                parseInt(req.body.patient_id, 10);
        }

        if (!patientId || isNaN(patientId)) {
            return res.status(400).json({
                error: "Invalid patient ID"
            });
        }

        // Patients may access only their own payment records.
        if (req.user.account_type === "patient") {
            if (Number(req.user.id) !== patientId) {
                return res.status(403).json({
                    error: "Access denied"
                });
            }

            req.authorizedPatientId = patientId;
            return next();
        }

        // Doctors may access payments only for patients
        // with whom they have an appointment relationship.
        const userRole = String(req.user.role || "").trim().toLowerCase();
        if (userRole === "doctor") {
            return requireDoctorAccount(req, res, async () => {
                const accessResult = await pool.query(
                    `
                    SELECT 1
                    FROM appointments
                    WHERE patient_id = $1
                      AND doctor_id = $2
                    LIMIT 1
                    `,
                    [
                        patientId,
                        req.doctorAccount.doctor_id
                    ]
                );

                if (accessResult.rows.length === 0) {
                    return res.status(403).json({
                        error: "Access denied: no doctor-patient relationship"
                    });
                }

                req.authorizedPatientId = patientId;
                next();
            });
        }

        // Other authenticated clinical/staff users
        // require an active staff account.
        return requireStaffAccount(req, res, () => {
            req.authorizedPatientId = patientId;
            next();
        });

    } catch (error) {
        console.error("Payment authorization error:", error);

        if (!res.headersSent) {
            return res.status(500).json({
                error: "Internal server error"
            });
        }
    }
}

async function requirePaymentReferenceIntegrity(
    req,
    res,
    patientId,
    appointmentId,
    consultationId
) {
    try {
        const parsedPatientId = parseInt(patientId, 10);

        if (!parsedPatientId || isNaN(parsedPatientId)) {
            return res.status(400).json({
                error: "Invalid patient ID."
            });
        }

        if (
            (appointmentId === undefined || appointmentId === null || appointmentId === "") &&
            (consultationId === undefined || consultationId === null || consultationId === "")
        ) {
            return res.status(400).json({
                error: "An appointment ID or consultation ID is required."
            });
        }

        let parsedAppointmentId = null;
        let parsedConsultationId = null;

        if (
            appointmentId !== undefined &&
            appointmentId !== null &&
            appointmentId !== ""
        ) {
            parsedAppointmentId = parseInt(appointmentId, 10);

            if (!parsedAppointmentId || isNaN(parsedAppointmentId)) {
                return res.status(400).json({
                    error: "Invalid appointment ID."
                });
            }

            const appointmentResult = await pool.query(
                `
                SELECT patient_id
                FROM appointments
                WHERE id = $1
                LIMIT 1
                `,
                [parsedAppointmentId]
            );

            if (appointmentResult.rows.length === 0) {
                return res.status(404).json({
                    error: "Appointment not found."
                });
            }

            if (
                Number(appointmentResult.rows[0].patient_id) !==
                parsedPatientId
            ) {
                return res.status(400).json({
                    error: "Appointment does not belong to the specified patient."
                });
            }
        }

        if (
            consultationId !== undefined &&
            consultationId !== null &&
            consultationId !== ""
        ) {
            parsedConsultationId = parseInt(consultationId, 10);

            if (!parsedConsultationId || isNaN(parsedConsultationId)) {
                return res.status(400).json({
                    error: "Invalid consultation ID."
                });
            }

            const consultationResult = await pool.query(
                `
                SELECT patient_id, appointment_id
                FROM consultations
                WHERE id = $1
                LIMIT 1
                `,
                [parsedConsultationId]
            );

            if (consultationResult.rows.length === 0) {
                return res.status(404).json({
                    error: "Consultation not found."
                });
            }

            const consultation =
                consultationResult.rows[0];

            if (
                Number(consultation.patient_id) !==
                parsedPatientId
            ) {
                return res.status(400).json({
                    error: "Consultation does not belong to the specified patient."
                });
            }

            if (
                parsedAppointmentId !== null &&
                (
                    consultation.appointment_id === null ||
                    Number(consultation.appointment_id) !==
                    parsedAppointmentId
                )
            ) {
                return res.status(400).json({
                    error: "Consultation does not belong to the specified appointment."
                });
            }
        }

        return true;

    } catch (error) {
        console.error(
            "Payment reference integrity validation error:",
            error
        );

        if (!res.headersSent) {
            res.status(500).json({
                error: "Unable to validate payment references."
            });
        }

        return false;
    }
}

async function createPaymentWithoutDuplicate(paymentValues) {
    const client = await pool.connect();
    let transactionStarted = false;

    try {
        await client.query("BEGIN");
        transactionStarted = true;

        const [patientId, appointmentId, consultationId] = paymentValues;
        const lockKeys = [];

        if (appointmentId !== null && appointmentId !== undefined) {
            lockKeys.push(
                `frantett-payment:patient:${patientId}:appointment:${appointmentId}`
            );
        }

        if (consultationId !== null && consultationId !== undefined) {
            lockKeys.push(
                `frantett-payment:patient:${patientId}:consultation:${consultationId}`
            );
        }

        lockKeys.sort();

        for (const lockKey of lockKeys) {
            await client.query(
                "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
                [lockKey]
            );
        }

        if (lockKeys.length > 0) {
            const existingPayment = await client.query(
                `
                SELECT id, status, appointment_id, consultation_id
                FROM payments
                WHERE patient_id = $1
                  AND status IN ('Pending', 'Paid')
                  AND (
                      ($2::bigint IS NOT NULL AND appointment_id = $2)
                      OR
                      ($3::bigint IS NOT NULL AND consultation_id = $3)
                  )
                ORDER BY created_at DESC
                LIMIT 1
                `,
                [patientId, appointmentId || null, consultationId || null]
            );

            if (existingPayment.rows.length > 0) {
                await client.query("ROLLBACK");
                transactionStarted = false;

                return {
                    duplicate: true,
                    existingPayment: existingPayment.rows[0]
                };
            }
        }

        const paymentResult = await client.query(
            `
            INSERT INTO payments (
                patient_id, appointment_id, consultation_id,
                amount, currency, payment_method, payment_provider,
                status, description
            )
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
            RETURNING *
            `,
            paymentValues
        );

        await client.query("COMMIT");
        transactionStarted = false;

        return {
            duplicate: false,
            payment: paymentResult.rows[0]
        };

    } catch (error) {
        if (transactionStarted) {
            await client.query("ROLLBACK").catch(() => {});
        }
        throw error;

    } finally {
        client.release();
    }
}
async function requirePaymentStaffAccess(req, res, next) {
    try {
        // Ordinary patients must never change payment status.
        if (req.user.account_type === "patient") {
            return res.status(403).json({
                error: "Access denied"
            });
        }

        // Doctors may update payment status only for their patients.
        const userRole = String(req.user.role || "").trim().toLowerCase();
        if (userRole === "doctor") {
            return requirePaymentPatientAccess(req, res, next);
        }

        // Other authenticated clinical/staff users require an active staff account.
        return requireStaffAccount(req, res, next);

    } catch (error) {
        console.error("Payment staff authorization error:", error);

        if (!res.headersSent) {
            return res.status(500).json({
                error: "Internal server error"
            });
        }
    }
}
async function requireDoctorPatientAccess(req, res, next) {

    /*
     * Staff/admin users retain their existing access.
     * Doctor users must be verified and must have an
     * appointment relationship with the requested patient.
     */

    const userRole =
        String(req.user?.role || "")
            .trim()
            .toLowerCase();

    if (userRole !== "doctor") {
        return next();
    }

    try {

        /*
         * Verify the authenticated user is actually linked
         * to an active Doctor profile.
         */
        if (
            !req.doctorAccount ||
            !req.doctorAccount.doctor_id
        ) {

            let verificationComplete = false;
            let verificationError = null;

            await requireDoctorAccount(
                req,
                res,
                () => {
                    verificationComplete = true;
                }
            );

            if (!verificationComplete) {
                return;
            }

        }

        const patientId =
            parseInt(
                req.params.patientId || req.params.id,
                10
            );

        if (isNaN(patientId)) {

            return res.status(400).json({
                message:
                    "Invalid patient ID."
            });

        }

        const accessResult =
            await pool.query(
                `
                SELECT 1
                FROM appointments
                WHERE patient_id = $1
                  AND doctor_id = $2
                LIMIT 1
                `,
                [
                    patientId,
                    req.doctorAccount.doctor_id
                ]
            );

        if (accessResult.rows.length === 0) {

            return res.status(403).json({
                message:
                    "You are not authorized to access this patient's records."
            });

        }

        req.authorizedPatientId = patientId;

        next();

    } catch (error) {

        console.error(
            "Doctor patient authorization error:",
            error
        );

        return res.status(500).json({
            message:
                "Unable to verify patient access."
        });

    }
}
async function requireStaffAccount(req, res, next) {

    if (!req.user || !req.user.id) {

        return res.status(401).json({
            message: "Authentication required."
        });
    }

    try {

        const result = await pool.query(
            `
                SELECT
                    id,
                    email,
                    role,
                    full_name,
                    phone,
                    status
                FROM users
                WHERE id = $1
                LIMIT 1
            `,
            [req.user.id]
        );

        if (result.rows.length === 0) {

            return res.status(403).json({
                message: "Staff account not found."
            });
        }

        const account =
            result.rows[0];

        if (
            String(account.status).toLowerCase() !==
            "active"
        ) {

            return res.status(403).json({
                message: "This staff account is not active."
            });
        }

        req.staffAccount = account;

        next();

    } catch (error) {

        console.error(
            "Error verifying staff account:",
            error
        );

        return res.status(500).json({
            message: "Unable to verify staff account."
        });
    }
}

function requireContactMessageAccess(req, res, next) {

    const role =
        String(
            req.staffAccount?.role ||
            req.user?.role ||
            ""
        ).trim().toLowerCase();

    const isAdministrator =
        req.user?.isAdmin === true ||
        role === "admin";

    const isAllowedStaffRole =
        role === "staff" ||
        role === "reception" ||
        role === "receptionist";

    if (!isAdministrator && !isAllowedStaffRole) {

        return res.status(403).json({
            message:
                "Contact message access required."
        });
    }

    next();
}

function requireReportsCollectionAccess(req, res, next) {

    const role =
        String(
            req.staffAccount?.role ||
            req.user?.role ||
            ""
        ).toLowerCase();

    const isAdministrator =
        req.user?.isAdmin === true ||
        role === "admin";

    const isAllowedStaffRole =
        role === "staff" ||
        role === "nurse";

    if (!isAdministrator && !isAllowedStaffRole) {

        return res.status(403).json({
            message:
                "Staff reports access required."
        });
    }

    next();
}
async function createSecurityVerificationCode({
    userId,
    purpose,
    targetEmail,
    pendingEmail
}) {

    const normalizedTarget =
        normalizeSecurityEmail(targetEmail);

    const normalizedPending =
        pendingEmail
            ? normalizeSecurityEmail(pendingEmail)
            : null;

    const recent =
        await pool.query(
            `
                SELECT created_at
                FROM security_verification_codes
                WHERE user_id = $1
                  AND purpose = $2
                  AND consumed_at IS NULL
                  AND verified_at IS NULL
                ORDER BY created_at DESC
                LIMIT 1
            `,
            [
                userId,
                purpose
            ]
        );

    if (recent.rows.length > 0) {

        const createdAt =
            new Date(
                recent.rows[0].created_at
            );

        const secondsSinceCreation =
            (
                Date.now() -
                createdAt.getTime()
            ) / 1000;

        if (
            secondsSinceCreation <
            SECURITY_CODE_RESEND_SECONDS
        ) {

            const retryAfter =
                Math.ceil(
                    SECURITY_CODE_RESEND_SECONDS -
                    secondsSinceCreation
                );

            const error =
                new Error(
                    `Please wait ${retryAfter} seconds before requesting another code.`
                );

            error.code =
                "SECURITY_CODE_RATE_LIMITED";

            throw error;
        }
    }

    await pool.query(
        `
            UPDATE security_verification_codes
            SET consumed_at = CURRENT_TIMESTAMP
            WHERE user_id = $1
              AND purpose = $2
              AND consumed_at IS NULL
              AND verified_at IS NULL
        `,
        [
            userId,
            purpose
        ]
    );

    const code =
        generateSecurityCode();

    const codeHash =
        hashSecurityCode(code);

    await pool.query(
        `
            INSERT INTO security_verification_codes
            (
                user_id,
                purpose,
                code_hash,
                target_email,
                pending_email,
                expires_at,
                attempts,
                max_attempts
            )
            VALUES
            (
                $1,
                $2,
                $3,
                $4,
                $5,
                CURRENT_TIMESTAMP +
                    INTERVAL '${SECURITY_CODE_EXPIRY_MINUTES} minutes',
                0,
                $6
            )
        `,
        [
            userId,
            purpose,
            codeHash,
            normalizedTarget,
            normalizedPending,
            SECURITY_CODE_MAX_ATTEMPTS
        ]
    );

    return {
        code,
        targetEmail: normalizedTarget
    };
}

async function verifySecurityCode({
    userId,
    purpose,
    code
}) {

    const result =
        await pool.query(
            `
                SELECT
                    id,
                    code_hash,
                    target_email,
                    pending_email,
                    expires_at,
                    attempts,
                    max_attempts
                FROM security_verification_codes
                WHERE user_id = $1
                  AND purpose = $2
                  AND consumed_at IS NULL
                  AND verified_at IS NULL
                ORDER BY created_at DESC
                LIMIT 1
            `,
            [
                userId,
                purpose
            ]
        );

    if (result.rows.length === 0) {

        return {
            ok: false,
            status: 400,
            message:
                "No active verification code was found."
        };
    }

    const record =
        result.rows[0];

    if (
        new Date(record.expires_at).getTime() <=
        Date.now()
    ) {

        await pool.query(
            `
                UPDATE security_verification_codes
                SET consumed_at = CURRENT_TIMESTAMP
                WHERE id = $1
            `,
            [record.id]
        );

        return {
            ok: false,
            status: 400,
            message:
                "The verification code has expired."
        };
    }

    if (
        Number(record.attempts) >=
        Number(record.max_attempts)
    ) {

        await pool.query(
            `
                UPDATE security_verification_codes
                SET consumed_at = CURRENT_TIMESTAMP
                WHERE id = $1
            `,
            [record.id]
        );

        return {
            ok: false,
            status: 429,
            message:
                "Too many incorrect attempts. Please request a new code."
        };
    }

    const suppliedHash =
        hashSecurityCode(code);

    if (
        !crypto.timingSafeEqual(
            Buffer.from(record.code_hash, "utf8"),
            Buffer.from(suppliedHash, "utf8")
        )
    ) {

        const updated =
            await pool.query(
                `
                    UPDATE security_verification_codes
                    SET attempts = attempts + 1
                    WHERE id = $1
                    RETURNING attempts, max_attempts
                `,
                [record.id]
            );

        const attempts =
            Number(updated.rows[0].attempts);

        const maxAttempts =
            Number(updated.rows[0].max_attempts);

        if (attempts >= maxAttempts) {

            await pool.query(
                `
                    UPDATE security_verification_codes
                    SET consumed_at = CURRENT_TIMESTAMP
                    WHERE id = $1
                `,
                [record.id]
            );

            return {
                ok: false,
                status: 429,
                message:
                    "Too many incorrect attempts. Please request a new code."
            };
        }

        return {
            ok: false,
            status: 400,
            message:
                `Incorrect verification code. ${maxAttempts - attempts} attempts remaining.`
        };
    }

    await pool.query(
        `
            UPDATE security_verification_codes
            SET
                verified_at = CURRENT_TIMESTAMP,
                consumed_at = CURRENT_TIMESTAMP
            WHERE id = $1
        `,
        [record.id]
    );

    return {
        ok: true,
        targetEmail: record.target_email,
        pendingEmail: record.pending_email
    };
}

/* REQUEST EMAIL CHANGE ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¾ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â SEND CODE TO CURRENT EMAIL */

app.post(
    "/api/settings/email/request",
    authenticateToken,
    requireStaffAccount,
    async (req, res) => {

        try {

            const newEmail =
                normalizeSecurityEmail(
                    req.body && req.body.new_email
                );

            if (!isValidSecurityEmail(newEmail)) {

                return res.status(400).json({
                    message:
                        "Please enter a valid new email address."
                });
            }

            const currentEmail =
                normalizeSecurityEmail(
                    req.staffAccount.email
                );

            if (newEmail === currentEmail) {

                return res.status(400).json({
                    message:
                        "The new email address must be different from your current email."
                });
            }

            const duplicate =
                await pool.query(
                    `
                        SELECT id
                        FROM users
                        WHERE LOWER(email) = LOWER($1)
                          AND id <> $2
                        LIMIT 1
                    `,
                    [
                        newEmail,
                        req.staffAccount.id
                    ]
                );

            if (duplicate.rows.length > 0) {

                return res.status(409).json({
                    message:
                        "That email address is already associated with another account."
                });
            }

            const securityCode =
                await createSecurityVerificationCode({
                    userId: req.staffAccount.id,
                    purpose: "email_change_current",
                    targetEmail: currentEmail,
                    pendingEmail: newEmail
                });

            try {

                await sendSecurityEmail({
                    to: currentEmail,
                    subject:
                        "FranTett Healthcare ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¾ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â Email Change Verification",
                    title:
                        "Verify Your Email Change",
                    message:
                        "A request was made to change the email address on your FranTett Healthcare staff account. Enter the verification code in Settings to continue.",
                    code: securityCode.code
                });

            } catch (mailError) {

                await pool.query(
                    `
                        UPDATE security_verification_codes
                        SET consumed_at = CURRENT_TIMESTAMP
                        WHERE user_id = $1
                          AND purpose = $2
                          AND consumed_at IS NULL
                          AND verified_at IS NULL
                    `,
                    [
                        req.staffAccount.id,
                        "email_change_current"
                    ]
                );

                if (
                    mailError.code ===
                    "SMTP_NOT_CONFIGURED"
                ) {

                    return res.status(503).json({
                        message:
                            "Security email service is not configured yet. Add the SMTP settings to the local .env file before requesting verification codes."
                    });
                }

                throw mailError;
            }

            return res.json({
                success: true,
                message:
                    "A verification code was sent to your current email address.",
                masked_email:
                    currentEmail.replace(
                        /^(.{1,2}).*(@.*)$/,
                        "$1***$2"
                    )
            });

        } catch (error) {

            console.error(
                "Error requesting email change verification:",
                error
            );

            return res.status(500).json({
                message:
                    "Unable to send the email-change verification code."
            });
        }
    }
);

/* VERIFY CURRENT EMAIL CODE ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¾ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â SEND SECOND CODE TO NEW EMAIL */

app.post(
    "/api/settings/email/verify-current",
    authenticateToken,
    requireStaffAccount,
    async (req, res) => {

        try {

            const code =
                String(
                    req.body && req.body.code || ""
                ).trim();

            if (!/^\d{6}$/.test(code)) {

                return res.status(400).json({
                    message:
                        "Enter the 6-digit verification code."
                });
            }

            const verification =
                await verifySecurityCode({
                    userId: req.staffAccount.id,
                    purpose:
                        "email_change_current",
                    code
                });

            if (!verification.ok) {

                return res.status(
                    verification.status
                ).json({
                    message:
                        verification.message
                });
            }

            const newEmail =
                normalizeSecurityEmail(
                    verification.pendingEmail
                );

            if (
                !newEmail ||
                !isValidSecurityEmail(newEmail)
            ) {

                return res.status(400).json({
                    message:
                        "The pending email-change request is invalid."
                });
            }

            const duplicate =
                await pool.query(
                    `
                        SELECT id
                        FROM users
                        WHERE LOWER(email) = LOWER($1)
                          AND id <> $2
                        LIMIT 1
                    `,
                    [
                        newEmail,
                        req.staffAccount.id
                    ]
                );

            if (duplicate.rows.length > 0) {

                return res.status(409).json({
                    message:
                        "That email address is already associated with another account."
                });
            }

            const newEmailCode =
                await createSecurityVerificationCode({
                    userId: req.staffAccount.id,
                    purpose:
                        "email_change_new",
                    targetEmail: newEmail,
                    pendingEmail: newEmail
                });

            try {

                await sendSecurityEmail({
                    to: newEmail,
                    subject:
                        "FranTett Healthcare ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¾ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â Confirm New Email Address",
                    title:
                        "Confirm Your New Email Address",
                    message:
                        "Your current email address has been verified. Enter the new verification code in FranTett Healthcare Settings to confirm ownership of this email address.",
                    code: newEmailCode.code
                });

            } catch (mailError) {

                await pool.query(
                    `
                        UPDATE security_verification_codes
                        SET consumed_at = CURRENT_TIMESTAMP
                        WHERE user_id = $1
                          AND purpose = $2
                          AND consumed_at IS NULL
                          AND verified_at IS NULL
                    `,
                    [
                        req.staffAccount.id,
                        "email_change_new"
                    ]
                );

                if (
                    mailError.code ===
                    "SMTP_NOT_CONFIGURED"
                ) {

                    return res.status(503).json({
                        message:
                            "Security email service is not configured yet."
                    });
                }

                throw mailError;
            }

            return res.json({
                success: true,
                message:
                    "Your current email was verified. A second verification code was sent to the new email address.",
                masked_email:
                    newEmail.replace(
                        /^(.{1,2}).*(@.*)$/,
                        "$1***$2"
                    )
            });

        } catch (error) {

            console.error(
                "Error verifying current email:",
                error
            );

            return res.status(500).json({
                message:
                    "Unable to continue the email-change verification."
            });
        }
    }
);

/* FRANTETT-SECURITY-EMAIL-RESEND-NEW-BEGIN */

/* RESEND NEW-EMAIL VERIFICATION CODE */

app.post(
    "/api/settings/email/resend-new",
    authenticateToken,
    requireStaffAccount,
    async (req, res) => {

        try {

            const pendingResult =
                await pool.query(
                    `
                        SELECT
                            id,
                            target_email,
                            pending_email,
                            expires_at,
                            created_at
                        FROM security_verification_codes
                        WHERE user_id = $1
                          AND purpose = 'email_change_new'
                          AND consumed_at IS NULL
                          AND verified_at IS NULL
                          AND pending_email IS NOT NULL
                        ORDER BY created_at DESC
                        LIMIT 1
                    `,
                    [
                        req.staffAccount.id
                    ]
                );

            if (pendingResult.rows.length === 0) {

                return res.status(400).json({
                    message:
                        "There is no active new-email verification request to resend."
                });

            }

            const pendingRecord =
                pendingResult.rows[0];

            const newEmail =
                normalizeSecurityEmail(
                    pendingRecord.pending_email
                );

            if (
                !newEmail ||
                !isValidSecurityEmail(newEmail)
            ) {

                return res.status(400).json({
                    message:
                        "The pending email-change request is invalid."
                });

            }

            const duplicate =
                await pool.query(
                    `
                        SELECT id
                        FROM users
                        WHERE LOWER(email) = LOWER($1)
                          AND id <> $2
                        LIMIT 1
                    `,
                    [
                        newEmail,
                        req.staffAccount.id
                    ]
                );

            if (duplicate.rows.length > 0) {

                return res.status(409).json({
                    message:
                        "That email address is already associated with another account."
                });

            }

            const newEmailCode =
                await createSecurityVerificationCode({
                    userId:
                        req.staffAccount.id,
                    purpose:
                        "email_change_new",
                    targetEmail:
                        newEmail,
                    pendingEmail:
                        newEmail
                });

            try {

                await sendSecurityEmail({
                    to:
                        newEmail,
                    subject:
                        "FranTett Healthcare ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¾ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â Confirm New Email Address",
                    title:
                        "Confirm Your New Email Address",
                    message:
                        "A new verification code was requested for your FranTett Healthcare staff account. Enter the new verification code in Settings to confirm ownership of this email address.",
                    code:
                        newEmailCode.code
                });

            } catch (mailError) {

                await pool.query(
                    `
                        UPDATE security_verification_codes
                        SET consumed_at = CURRENT_TIMESTAMP
                        WHERE user_id = $1
                          AND purpose = 'email_change_new'
                          AND consumed_at IS NULL
                          AND verified_at IS NULL
                    `,
                    [
                        req.staffAccount.id
                    ]
                );

                if (
                    mailError.code ===
                    "SMTP_NOT_CONFIGURED"
                ) {

                    return res.status(503).json({
                        message:
                            "Security email service is not configured yet."
                    });

                }

                throw mailError;
            }

            return res.json({
                success: true,
                message:
                    "A new verification code was sent to your pending new email address.",
                masked_email:
                    newEmail.replace(
                        /^(.{1,2}).*(@.*)$/,
                        "$1***$2"
                    )
            });

        } catch (error) {

            if (
                error &&
                error.code ===
                "SECURITY_CODE_RATE_LIMITED"
            ) {

                return res.status(429).json({
                    message:
                        error.message
                });

            }

            console.error(
                "Error resending new email verification:",
                error
            );

            return res.status(500).json({
                message:
                    "Unable to resend the new-email verification code."
            });

        }

    }
);

/* FRANTETT-SECURITY-EMAIL-RESEND-NEW-END */
/* VERIFY NEW EMAIL ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¾ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â COMPLETE EMAIL CHANGE */

app.post(
    "/api/settings/email/verify-new",
    authenticateToken,
    requireStaffAccount,
    async (req, res) => {

        try {

            const code =
                String(
                    req.body && req.body.code || ""
                ).trim();

            if (!/^\d{6}$/.test(code)) {

                return res.status(400).json({
                    message:
                        "Enter the 6-digit verification code."
                });
            }

            const verification =
                await verifySecurityCode({
                    userId: req.staffAccount.id,
                    purpose:
                        "email_change_new",
                    code
                });

            if (!verification.ok) {

                return res.status(
                    verification.status
                ).json({
                    message:
                        verification.message
                });
            }

            const newEmail =
                normalizeSecurityEmail(
                    verification.pendingEmail
                );

            if (
                !newEmail ||
                !isValidSecurityEmail(newEmail)
            ) {

                return res.status(400).json({
                    message:
                        "The new email address is invalid."
                });
            }

            const duplicate =
                await pool.query(
                    `
                        SELECT id
                        FROM users
                        WHERE LOWER(email) = LOWER($1)
                          AND id <> $2
                        LIMIT 1
                    `,
                    [
                        newEmail,
                        req.staffAccount.id
                    ]
                );

            if (duplicate.rows.length > 0) {

                return res.status(409).json({
                    message:
                        "That email address is already associated with another account."
                });
            }

            const oldEmail =
                normalizeSecurityEmail(
                    req.staffAccount.email
                );

            await pool.query(
                `
                    UPDATE users
                    SET email = $1
                    WHERE id = $2
                `,
                [
                    newEmail,
                    req.staffAccount.id
                ]
            );

            const role =
                req.staffAccount.role;

            const fullName =
                req.staffAccount.full_name ||
                "";

            const isAdmin =
                String(role).toLowerCase() ===
                "admin";

            const newToken =
                jwt.sign(
                    {
                        id:
                            req.staffAccount.id,
                        email:
                            newEmail,
                        role,
                        full_name:
                            fullName,
                        isAdmin
                    },
                    JWT_SECRET,
                    {
                        expiresIn: "2h"
                    }
                );

            try {

                await sendSecurityEmail({
                    to: oldEmail,
                    subject:
                        "FranTett Healthcare ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¾ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â Email Address Changed",
                    title:
                        "Email Address Changed",
                    message:
                        `The email address for your FranTett Healthcare staff account was changed to ${newEmail}. If you did not make this change, secure your account immediately.`
                });

            } catch (notificationError) {

                console.error(
                    "Email-change notification could not be sent:",
                    notificationError
                );
            }

            return res.json({
                success: true,
                message:
                    "Your email address has been changed successfully.",
                email:
                    newEmail,
                token:
                    newToken
            });

        } catch (error) {

            console.error(
                "Error completing email change:",
                error
            );

            return res.status(500).json({
                message:
                    "Unable to complete the email change."
            });
        }
    }
);

/* REQUEST PASSWORD CHANGE ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¾ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â SEND CODE */

app.post(
    "/api/settings/password/request",
    authenticateToken,
    requireStaffAccount,
    async (req, res) => {

        try {

            const currentEmail =
                normalizeSecurityEmail(
                    req.staffAccount.email
                );

            const securityCode =
                await createSecurityVerificationCode({
                    userId: req.staffAccount.id,
                    purpose:
                        "password_change",
                    targetEmail: currentEmail
                });

            try {

                await sendSecurityEmail({
                    to: currentEmail,
                    subject:
                        "FranTett Healthcare ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¾ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â Password Change Verification",
                    title:
                        "Verify Your Password Change",
                    message:
                        "A request was made to change the password on your FranTett Healthcare staff account. Enter the verification code in Settings to continue.",
                    code: securityCode.code
                });

            } catch (mailError) {

                await pool.query(
                    `
                        UPDATE security_verification_codes
                        SET consumed_at = CURRENT_TIMESTAMP
                        WHERE user_id = $1
                          AND purpose = $2
                          AND consumed_at IS NULL
                          AND verified_at IS NULL
                    `,
                    [
                        req.staffAccount.id,
                        "password_change"
                    ]
                );

                if (
                    mailError.code ===
                    "SMTP_NOT_CONFIGURED"
                ) {

                    return res.status(503).json({
                        message:
                            "Security email service is not configured yet. Add the SMTP settings to the local .env file before requesting verification codes."
                    });
                }

                throw mailError;
            }

            return res.json({
                success: true,
                message:
                    "A password-change verification code was sent to your current email address.",
                masked_email:
                    currentEmail.replace(
                        /^(.{1,2}).*(@.*)$/,
                        "$1***$2"
                    )
            });

        } catch (error) {

            console.error(
                "Error requesting password change verification:",
                error
            );

            return res.status(500).json({
                message:
                    "Unable to send the password-change verification code."
            });
        }
    }
);

/* COMPLETE PASSWORD CHANGE */

app.post(
    "/api/settings/password/change",
    authenticateToken,
    requireStaffAccount,
    async (req, res) => {

        try {

            const code =
                String(
                    req.body && req.body.code || ""
                ).trim();

            const currentPassword =
                String(
                    req.body && req.body.current_password || ""
                );

            const newPassword =
                String(
                    req.body && req.body.new_password || ""
                );

            const confirmPassword =
                String(
                    req.body && req.body.confirm_password || ""
                );

            if (!/^\d{6}$/.test(code)) {

                return res.status(400).json({
                    message:
                        "Enter the 6-digit verification code."
                });
            }

            if (!currentPassword) {

                return res.status(400).json({
                    message:
                        "Enter your current password."
                });
            }

            if (newPassword.length < 8) {

                return res.status(400).json({
                    message:
                        "Your new password must be at least 8 characters long."
                });
            }

            if (newPassword !== confirmPassword) {

                return res.status(400).json({
                    message:
                        "The new password and confirmation do not match."
                });
            }

            if (newPassword === currentPassword) {

                return res.status(400).json({
                    message:
                        "Your new password must be different from your current password."
                });
            }

            const verification =
                await verifySecurityCode({
                    userId: req.staffAccount.id,
                    purpose:
                        "password_change",
                    code
                });

            if (!verification.ok) {

                return res.status(
                    verification.status
                ).json({
                    message:
                        verification.message
                });
            }

            const accountResult =
                await pool.query(
                    `
                        SELECT password
                        FROM users
                        WHERE id = $1
                        LIMIT 1
                    `,
                    [
                        req.staffAccount.id
                    ]
                );

            if (accountResult.rows.length === 0) {

                return res.status(404).json({
                    message:
                        "Staff account could not be found."
                });
            }

            const passwordMatches =
                await bcrypt.compare(
                    currentPassword,
                    accountResult.rows[0].password
                );

            if (!passwordMatches) {

                return res.status(401).json({
                    message:
                        "The current password is incorrect."
                });
            }

            const hashedPassword =
                await bcrypt.hash(
                    newPassword,
                    12
                );

            await pool.query(
                `
                    UPDATE users
                    SET password = $1
                    WHERE id = $2
                `,
                [
                    hashedPassword,
                    req.staffAccount.id
                ]
            );

            const role =
                req.staffAccount.role;

            const fullName =
                req.staffAccount.full_name ||
                "";

            const isAdmin =
                String(role).toLowerCase() ===
                "admin";

            const newToken =
                jwt.sign(
                    {
                        id:
                            req.staffAccount.id,
                        email:
                            req.staffAccount.email,
                        role,
                        full_name:
                            fullName,
                        isAdmin
                    },
                    JWT_SECRET,
                    {
                        expiresIn: "2h"
                    }
                );

            try {

                await sendSecurityEmail({
                    to:
                        normalizeSecurityEmail(
                            req.staffAccount.email
                        ),
                    subject:
                        "FranTett Healthcare ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¾ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â Password Changed",
                    title:
                        "Password Changed Successfully",
                    message:
                        "Your FranTett Healthcare staff-account password was changed successfully. If you did not make this change, secure your account immediately."
                });

            } catch (notificationError) {

                console.error(
                    "Password-change notification could not be sent:",
                    notificationError
                );
            }

            return res.json({
                success: true,
                message:
                    "Your password has been changed successfully.",
                token:
                    newToken
            });

        } catch (error) {

            console.error(
                "Error changing staff password:",
                error
            );

            return res.status(500).json({
                message:
                    "Unable to change your password."
            });
        }
    }
);

/* ============================================================
   FRANTETT-SECURITY-SETTINGS-API-END
   ============================================================ */

function authenticatePatient(
    req,
    res,
    next
) {

    const authHeader =
        req.headers.authorization;

    const token =
        authHeader &&
        authHeader.split(" ")[1];

    if (!token) {

        return res.status(401).json({
            message:
                "Authentication required."
        });

    }

    jwt.verify(
        token,
        JWT_SECRET,
        (error, user) => {

            if (error) {

                return res.status(403).json({
                    message:
                        "Invalid or expired token."
                });

            }

            if (
                user.account_type !==
                "patient"
            ) {

                return res.status(403).json({
                    message:
                        "Patient access only."
                });

            }

            req.patient = user;

            next();

        }
    );

}

// ==========================================
// FRANTETT PATIENT DOCUMENT API
// ==========================================
// FRANTETT-PATIENT-DOCUMENT-API-V1

// Patient: upload a document for their own patient record.
app.post(
    "/api/patient/documents",
    authenticatePatient,
    patientDocumentUpload.single("document"),
    async (req, res) => {

        try {

            if (!req.file) {
                return res.status(400).json({
                    message:
                        "A document file is required."
                });
            }

            const patientId =
                Number(req.patient.id);

            if (
                !Number.isInteger(patientId) ||
                patientId <= 0
            ) {

                fs.unlink(
                    req.file.path,
                    () => {}
                );

                return res.status(400).json({
                    message:
                        "Invalid patient account."
                });
            }

            const {
                document_name,
                appointment_id,
                consultation_id
            } = req.body;

            const documentName =
                String(
                    document_name ||
                    req.file.originalname
                ).trim();

            if (!documentName) {

                fs.unlink(
                    req.file.path,
                    () => {}
                );

                return res.status(400).json({
                    message:
                        "Document name is required."
                });
            }

            const appointmentId =
                appointment_id
                    ? Number(appointment_id)
                    : null;

            const consultationId =
                consultation_id
                    ? Number(consultation_id)
                    : null;

            // Verify any supplied appointment belongs to this patient.
            if (appointmentId !== null) {
                if (
                    !Number.isInteger(appointmentId) ||
                    appointmentId <= 0
                ) {
                    fs.unlink(req.file.path, () => {});

                    return res.status(400).json({
                        message:
                            "Invalid appointment ID."
                    });
                }

                const appointmentResult =
                    await pool.query(
                        `
                        SELECT
                            id,
                            patient_id
                        FROM appointments
                        WHERE id = $1
                        LIMIT 1
                        `,
                        [appointmentId]
                    );

                if (appointmentResult.rows.length === 0) {
                    fs.unlink(req.file.path, () => {});

                    return res.status(404).json({
                        message:
                            "Appointment not found."
                    });
                }

                if (
                    Number(appointmentResult.rows[0].patient_id) !==
                    patientId
                ) {
                    fs.unlink(req.file.path, () => {});

                    return res.status(403).json({
                        message:
                            "Appointment does not belong to this patient."
                    });
                }
            }

            // Verify any supplied consultation belongs to this patient.
            if (consultationId !== null) {
                if (
                    !Number.isInteger(consultationId) ||
                    consultationId <= 0
                ) {
                    fs.unlink(req.file.path, () => {});

                    return res.status(400).json({
                        message:
                            "Invalid consultation ID."
                    });
                }

                const consultationResult =
                    await pool.query(
                        `
                        SELECT
                            id,
                            patient_id,
                            appointment_id
                        FROM consultations
                        WHERE id = $1
                        LIMIT 1
                        `,
                        [consultationId]
                    );

                if (consultationResult.rows.length === 0) {
                    fs.unlink(req.file.path, () => {});

                    return res.status(404).json({
                        message:
                            "Consultation not found."
                    });
                }

                const consultation =
                    consultationResult.rows[0];

                if (
                    Number(consultation.patient_id) !==
                    patientId
                ) {
                    fs.unlink(req.file.path, () => {});

                    return res.status(403).json({
                        message:
                            "Consultation does not belong to this patient."
                    });
                }

                // If both IDs are supplied, ensure they refer
                // to the same appointment relationship.
                if (
                    appointmentId !== null &&
                    consultation.appointment_id !== null &&
                    Number(consultation.appointment_id) !==
                    appointmentId
                ) {
                    fs.unlink(req.file.path, () => {});

                    return res.status(400).json({
                        message:
                            "Consultation does not belong to the supplied appointment."
                    });
                }
            }

            const result =
                await pool.query(
                    `
                    INSERT INTO patient_documents (
                        patient_id,
                        appointment_id,
                        consultation_id,
                        document_name,
                        original_filename,
                        stored_filename,
                        mime_type,
                        file_size,
                        uploaded_by_type,
                        uploaded_by_id
                    )
                    VALUES (
                        $1,
                        $2,
                        $3,
                        $4,
                        $5,
                        $6,
                        $7,
                        $8,
                        $9,
                        $10
                    )
                    RETURNING
                        id,
                        patient_id,
                        appointment_id,
                        consultation_id,
                        document_name,
                        original_filename,
                        mime_type,
                        file_size,
                        uploaded_by_type,
                        uploaded_at
                    `,
                    [
                        patientId,
                        Number.isInteger(appointmentId)
                            ? appointmentId
                            : null,
                        Number.isInteger(consultationId)
                            ? consultationId
                            : null,
                        documentName,
                        req.file.originalname,
                        req.file.filename,
                        req.file.mimetype,
                        req.file.size,
                        "patient",
                        patientId
                    ]
                );

            return res.status(201).json({
                success: true,
                document: result.rows[0]
            });

        } catch (error) {

            if (req.file && req.file.path) {
                fs.unlink(
                    req.file.path,
                    () => {}
                );
            }

            console.error(
                "Error uploading patient document:",
                error
            );

            return res.status(500).json({
                message:
                    "Unable to upload document."
            });
        }
    }
);


// Patient: list only their own documents.
app.get(
    "/api/patient/documents",
    authenticatePatient,
    async (req, res) => {

        try {

            const patientId =
                Number(req.patient.id);

            if (
                !Number.isInteger(patientId) ||
                patientId <= 0
            ) {
                return res.status(400).json({
                    message:
                        "Invalid patient account."
                });
            }

            const result =
                await pool.query(
                    `
                    SELECT
                        id,
                        patient_id,
                        appointment_id,
                        consultation_id,
                        document_name,
                        original_filename,
                        mime_type,
                        file_size,
                        uploaded_by_type,
                        uploaded_at
                    FROM patient_documents
                    WHERE patient_id = $1
                    ORDER BY uploaded_at DESC, id DESC
                    `,
                    [patientId]
                );

            return res.json({
                success: true,
                documents: result.rows
            });

        } catch (error) {

            console.error(
                "Error loading patient documents:",
                error
            );

            return res.status(500).json({
                message:
                    "Unable to load documents."
            });
        }
    }
);
// ==========================================
// FRANTETT DOCTOR APPOINTMENT DOCUMENT ACCESS
// ==========================================
// FRANTETT-DOCTOR-APPOINTMENT-DOCUMENT-LIST-V1
//
// Doctors may only list documents attached
// to appointments assigned to their own
// linked Doctor profile.
// ==========================================

app.get(
    "/api/doctor/appointments/:appointmentId/documents",
    authenticateToken,
    requireDoctorAccount,
    async (req, res) => {

        try {

            const appointmentId =
                Number(req.params.appointmentId);

            if (
                !Number.isInteger(appointmentId) ||
                appointmentId <= 0
            ) {

                return res.status(400).json({
                    message:
                        "Valid appointment ID is required."
                });

            }

            const result =
                await pool.query(
                    `
                    SELECT
                        pd.id,
                        pd.patient_id,
                        pd.appointment_id,
                        pd.consultation_id,
                        pd.document_name,
                        pd.original_filename,
                        pd.mime_type,
                        pd.file_size,
                        pd.uploaded_by_type,
                        pd.uploaded_at

                    FROM patient_documents pd

                    INNER JOIN appointments a
                        ON a.id = pd.appointment_id

                    WHERE pd.appointment_id = $1

                      AND a.doctor_id =
                          $2

                    ORDER BY
                        pd.uploaded_at DESC,
                        pd.id DESC
                    `,
                    [
                        appointmentId,
                        req.doctorAccount.doctor_id
                    ]
                );

            return res.json(
                result.rows
            );

        } catch (error) {

            console.error(
                "Error loading Doctor appointment documents:",
                error
            );

            return res.status(500).json({
                message:
                    "Unable to load appointment documents."
            });

        }

    }
);

// ==========================================
// ==========================================
// FRANTETT STAFF DOCUMENT ACCESS
// ==========================================
// FRANTETT-STAFF-DOCUMENT-ACCESS-V1

// Staff/doctor: list documents belonging to a patient.
app.get(
    "/api/patients/:patientId/documents",
    authenticateToken,
    requireDoctorPatientAccess,
    async (req, res) => {

        try {

            const patientId =
                Number(req.params.patientId);

            if (
                !Number.isInteger(patientId) ||
                patientId <= 0
            ) {
                return res.status(400).json({
                    message:
                        "Valid patient ID is required."
                });
            }

            const patientResult =
                await pool.query(
                    `
                    SELECT id
                    FROM patients
                    WHERE id = $1
                    `,
                    [patientId]
                );

            if (patientResult.rows.length === 0) {
                return res.status(404).json({
                    message:
                        "Patient not found."
                });
            }

            const result =
                await pool.query(
                    `
                    SELECT
                        id,
                        patient_id,
                        appointment_id,
                        consultation_id,
                        document_name,
                        original_filename,
                        mime_type,
                        file_size,
                        uploaded_by_type,
                        uploaded_at
                    FROM patient_documents
                    WHERE patient_id = $1
                    ORDER BY uploaded_at DESC, id DESC
                    `,
                    [patientId]
                );

            return res.json({
                success: true,
                documents: result.rows
            });

        } catch (error) {

            console.error(
                "Error loading staff patient documents:",
                error
            );

            return res.status(500).json({
                message:
                    "Unable to load patient documents."
            });
        }
    }
);


// ==========================================
// FRANTETT DOCTOR APPOINTMENT DOCUMENT FILE
// ==========================================
// FRANTETT-DOCTOR-APPOINTMENT-DOCUMENT-FILE-V1
//
// Doctors may only open documents attached
// to appointments assigned to their own
// linked Doctor profile.
// ==========================================

app.get(
    "/api/doctor/appointment-documents/:id/file",
    authenticateToken,
    requireDoctorAccount,
    async (req, res) => {

        try {

            const documentId =
                Number(req.params.id);

            if (
                !Number.isInteger(documentId) ||
                documentId <= 0
            ) {

                return res.status(400).json({
                    message:
                        "Valid document ID is required."
                });

            }

            const result =
                await pool.query(
                    `
                    SELECT
                        pd.id,
                        pd.original_filename,
                        pd.stored_filename,
                        pd.mime_type,
                        pd.file_size

                    FROM patient_documents pd

                    INNER JOIN appointments a
                        ON a.id = pd.appointment_id

                    WHERE pd.id = $1

                      AND a.doctor_id =
                          $2

                    LIMIT 1
                    `,
                    [
                        documentId,
                        req.doctorAccount.doctor_id
                    ]
                );

            if (result.rows.length === 0) {

                return res.status(404).json({
                    message:
                        "Document not found or not assigned to this Doctor."
                });

            }

            const document =
                result.rows[0];



            const filePath =
                path.join(
                    patientDocumentsDirectory,
                    document.stored_filename
                );

            if (!fs.existsSync(filePath)) {

                return res.status(404).json({
                    message:
                        "Document file is unavailable."
                });

            }

            res.setHeader(
                "Content-Type",
                document.mime_type
            );

            res.setHeader(
                "Content-Length",
                String(document.file_size)
            );

            res.setHeader(
                "Content-Disposition",
                `inline; filename="${document.original_filename.replace(/"/g, "")}"`
            );

            return res.sendFile(filePath);

        } catch (error) {

            console.error(
                "Error loading Doctor appointment document file:",
                error
            );

            return res.status(500).json({
                message:
                    "Unable to open appointment document."
            });

        }

    }
);

// ==========================================
// Staff/doctor: securely view a patient's document file.
app.get(
    "/api/patient-documents/:id/file",
    authenticateToken,
    requireStaffAccount,
    async (req, res) => {

        try {

            const documentId =
                Number(req.params.id);

            if (
                !Number.isInteger(documentId) ||
                documentId <= 0
            ) {
                return res.status(400).json({
                    message:
                        "Valid document ID is required."
                });
            }

            const result =
                await pool.query(
                    `
                    SELECT
                        id,
                        patient_id,
                        original_filename,
                        stored_filename,
                        mime_type,
                        file_size
                    FROM patient_documents
                    WHERE id = $1
                    `,
                    [documentId]
                );

            if (result.rows.length === 0) {
                return res.status(404).json({
                    message:
                        "Document not found."
                });
            }

            const document =
                result.rows[0];

            const userRole =
                String(req.staffAccount?.role || "")
                    .trim()
                    .toLowerCase();

            const isAdministrator =
                req.user?.isAdmin === true ||
                userRole === "admin";

            const isAllowedStaffRole =
                userRole === "staff" ||
                userRole === "nurse";

            const isDoctor =
                userRole === "doctor";

            if (
                !isAdministrator &&
                !isAllowedStaffRole &&
                !isDoctor
            ) {
                return res.status(403).json({
                    message:
                        "You are not authorized to view this patient's document."
                });
            }

            if (isDoctor) {

                let verificationComplete = false;

                await requireDoctorAccount(
                    req,
                    res,
                    () => {
                        verificationComplete = true;
                    }
                );

                if (!verificationComplete) {
                    return;
                }

                const accessResult =
                    await pool.query(
                        `
                        SELECT 1
                        FROM appointments
                        WHERE patient_id = $1
                        AND doctor_id = $2
                        LIMIT 1
                        `,
                        [
                            document.patient_id,
                            req.doctorAccount.doctor_id
                        ]
                    );

                if (accessResult.rows.length === 0) {
                    return res.status(403).json({
                        message:
                            "You are not authorized to view this patient's document."
                    });
                }
            }


            const filePath =
                path.join(
                    patientDocumentsDirectory,
                    document.stored_filename
                );

            if (!fs.existsSync(filePath)) {
                return res.status(404).json({
                    message:
                        "Document file is unavailable."
                });
            }

            res.setHeader(
                "Content-Type",
                document.mime_type
            );

            res.setHeader(
                "Content-Length",
                String(document.file_size)
            );

            res.setHeader(
                "Content-Disposition",
                `inline; filename="${document.original_filename.replace(/"/g, "")}"`
            );

            return res.sendFile(filePath);

        } catch (error) {

            console.error(
                "Error viewing patient document:",
                error
            );

            return res.status(500).json({
                message:
                    "Unable to open document."
            });
        }
    }
);
// ==========================================
// ==========================================
// FRANTETT PATIENT DOCUMENT VIEW API
// ==========================================
// FRANTETT PATIENT DOCUMENT VIEW API V1

app.get(
    "/api/patient/documents/:id/file",
    authenticatePatient,
    async (req, res) => {

        try {

            const documentId =
                Number(req.params.id);

            if (
                !Number.isInteger(documentId) ||
                documentId <= 0
            ) {
                return res.status(400).json({
                    message:
                        "Valid document ID is required."
                });
            }

            const patientId =
                Number(req.patient.id);

            if (
                !Number.isInteger(patientId) ||
                patientId <= 0
            ) {
                return res.status(403).json({
                    message:
                        "Patient identity is invalid."
                });
            }

            const result =
                await pool.query(
                    `
                    SELECT
                        id,
                        patient_id,
                        original_filename,
                        stored_filename,
                        mime_type,
                        file_size
                    FROM patient_documents
                    WHERE id = $1
                      AND patient_id = $2
                    `,
                    [documentId, patientId]
                );

            if (result.rows.length === 0) {
                return res.status(404).json({
                    message:
                        "Document not found."
                });
            }

            const document =
                result.rows[0];

            const filePath =
                path.join(
                    patientDocumentsDirectory,
                    document.stored_filename
                );

            if (!fs.existsSync(filePath)) {
                return res.status(404).json({
                    message:
                        "Document file is unavailable."
                });
            }

            res.setHeader(
                "Content-Type",
                document.mime_type
            );

            res.setHeader(
                "Content-Length",
                String(document.file_size)
            );

            res.setHeader(
                "Content-Disposition",
                `inline; filename="${document.original_filename.replace(/"/g, "")}"`
            );

            return res.sendFile(filePath);

        } catch (error) {

            console.error(
                "Error viewing patient document:",
                error
            );

            return res.status(500).json({
                message:
                    "Unable to open document."
            });
        }
    }
);


    // Patient: delete only their own uploaded document.
    app.delete(
        "/api/patient/documents/:id",
        authenticatePatient,
        async (req, res) => {

            try {

                const patientId =
                    Number(req.patient.id);

                const documentId =
                    Number(req.params.id);

                if (
                    !Number.isInteger(patientId) ||
                    patientId <= 0
                ) {
                    return res.status(400).json({
                        message:
                            "Invalid patient account."
                    });
                }

                if (
                    !Number.isInteger(documentId) ||
                    documentId <= 0
                ) {
                    return res.status(400).json({
                        message:
                            "Invalid document ID."
                    });
                }

                const result =
                    await pool.query(
                        `
                        SELECT
                            id,
                            stored_filename
                        FROM patient_documents
                        WHERE id = $1
                          AND patient_id = $2
                        `,
                        [
                            documentId,
                            patientId
                        ]
                    );

                if (result.rows.length === 0) {
                    return res.status(404).json({
                        message:
                            "Document not found."
                    });
                }

                const document =
                    result.rows[0];

                const filePath =
                    path.join(
                        patientDocumentsDirectory,
                        document.stored_filename
                    );

                if (fs.existsSync(filePath)) {
                    fs.unlinkSync(filePath);
                }

                await pool.query(
                    `
                    DELETE FROM patient_documents
                    WHERE id = $1
                      AND patient_id = $2
                    `,
                    [
                        documentId,
                        patientId
                    ]
                );

                return res.json({
                    success: true,
                    message:
                        "Document removed successfully."
                });

            } catch (error) {

                console.error(
                    "Error removing patient document:",
                    error
                );

                return res.status(500).json({
                    message:
                        "Unable to remove document."
                });
            }
        }
    );

// FRANTETT DOCUMENT DELETE API
// ==========================================
// FRANTETT-DOCUMENT-DELETE-API-V1

// Staff/doctor: delete a patient document.
app.delete(
    "/api/patient-documents/:id",
    authenticateToken,
    requireStaffAccount,
    async (req, res) => {

        try {

            const documentId =
                Number(req.params.id);

            if (
                !Number.isInteger(documentId) ||
                documentId <= 0
            ) {
                return res.status(400).json({
                    message:
                        "Valid document ID is required."
                });
            }

            const result =
                await pool.query(
                    `
                    SELECT
                        id,
                        patient_id,
                        stored_filename
                    FROM patient_documents
                    WHERE id = $1
                    `,
                    [documentId]
                );

            if (result.rows.length === 0) {
                return res.status(404).json({
                    message:
                        "Document not found."
                });
            }

            const document =
                result.rows[0];

            const userRole =
                String(req.staffAccount?.role || "")
                    .trim()
                    .toLowerCase();



            const isAdministrator =
                req.user?.isAdmin === true ||
                userRole === "admin";

            const isAllowedStaffRole =
                userRole === "staff" ||
                userRole === "nurse";

            const isDoctor =
                userRole === "doctor";

            if (
                !isAdministrator &&
                !isAllowedStaffRole &&
                !isDoctor
            ) {
                return res.status(403).json({
                    message:
                        "You are not authorized to delete this patient's document."
                });
            }
            if (userRole === "doctor") {

                let verificationComplete = false;

                await requireDoctorAccount(
                    req,
                    res,
                    () => {
                        verificationComplete = true;
                    }
                );

                if (!verificationComplete) {
                    return;
                }

                const accessResult =
                    await pool.query(
                        `
                        SELECT 1
                        FROM appointments
                        WHERE patient_id = $1
                          AND doctor_id = $2
                        LIMIT 1
                        `
                        ,
                        [
                            document.patient_id,
                            req.doctorAccount.doctor_id
                        ]
                    );

                if (accessResult.rows.length === 0) {
                    return res.status(403).json({
                        message:
                            "You are not authorized to delete this patient's document."
                    });
                }
            }


            const filePath =
                path.join(
                    patientDocumentsDirectory,
                    document.stored_filename
                );

            if (fs.existsSync(filePath)) {
                fs.unlinkSync(filePath);
            }

            await pool.query(
                `
                DELETE FROM patient_documents
                WHERE id = $1
                `,
                [documentId]
            );

            return res.json({
                success: true,
                message:
                    "Document deleted successfully."
            });

        } catch (error) {

            console.error(
                "Error deleting patient document:",
                error
            );

            return res.status(500).json({
                message:
                    "Unable to delete document."
            });
        }
    }
);
// ==========================================
// ==========================================
// PATIENT LIVEKIT VIDEO TOKEN
// ==========================================

app.post(
    "/api/patient/video/token",
    authenticatePatient,
    async (req, res) => {

        try {

            const {
                appointment_id,
                participant_name
            } = req.body;

            const appointmentId =
                parseInt(
                    appointment_id,
                    10
                );

            if (
                !Number.isInteger(appointmentId) ||
                appointmentId <= 0
            ) {

                return res.status(400).json({
                    message:
                        "Valid appointment ID is required."
                });

            }

            const result =
                await pool.query(
                    `
                    SELECT
                        id,
                        patient_id,
                        meeting_room,
                        meeting_provider,
                        status
                    FROM appointments
                    WHERE id = $1
                    LIMIT 1
                    `,
                    [appointmentId]
                );

            if (
                result.rows.length === 0
            ) {

                return res.status(404).json({
                    message:
                        "Appointment not found."
                });

            }

            const appointment =
                result.rows[0];

            if (
                Number(appointment.patient_id) !==
                Number(req.patient.id)
            ) {

                return res.status(403).json({
                    message:
                        "You are not authorized to join this appointment."
                });

            }

            if (
                appointment.status !==
                "Confirmed"
            ) {

                return res.status(400).json({
                    message:
                        "Video consultation is only available for confirmed appointments."
                });

            }

            if (!appointment.meeting_room) {

                return res.status(400).json({
                    message:
                        "No video meeting room exists for this appointment."
                });

            }

            if (
                appointment.meeting_provider !==
                "livekit"
            ) {

                return res.status(400).json({
                    message:
                        "This appointment is not configured for LiveKit."
                });

            }

            const LIVEKIT_API_KEY =
                process.env.LIVEKIT_API_KEY;

            const LIVEKIT_API_SECRET =
                process.env.LIVEKIT_API_SECRET;

            const LIVEKIT_URL =
                process.env.LIVEKIT_URL;

            if (
                !LIVEKIT_API_KEY ||
                !LIVEKIT_API_SECRET ||
                !LIVEKIT_URL
            ) {

                console.error(
                    "LiveKit environment variables are missing."
                );

                return res.status(500).json({
                    message:
                        "Video service is not configured."
                });

            }

            const participantIdentity =
                `patient-${req.patient.id}-${Date.now()}`;

            const participantName =
                participant_name ||
                req.patient.email ||
                `Patient ${req.patient.id}`;

            const token =
                new AccessToken(
                    LIVEKIT_API_KEY,
                    LIVEKIT_API_SECRET,
                    {
                        identity:
                            participantIdentity,
                        name:
                            participantName,
                        ttl:
                            "2h"
                    }
                );

            token.addGrant({
                roomJoin:
                    true,
                room:
                    appointment.meeting_room,
                canPublish:
                    true,
                canSubscribe:
                    true
            });

            const jwtToken =
                await token.toJwt();

            res.json({
                token:
                    jwtToken,
                serverUrl:
                    LIVEKIT_URL,
                roomName:
                    appointment.meeting_room
            });

        } catch (error) {

            console.error(
                "Patient LiveKit token error:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to create video access token."
            });

        }

    }
);


// OPTIONAL PATIENT AUTHENTICATION
// ==========================================

function optionalAuthenticatePatient(
    req,
    res,
    next
) {

    const authHeader =
        req.headers.authorization;

    if (!authHeader) {
        return next();
    }

    const token =
        authHeader.split(" ")[1];

    if (!token) {

        return res.status(401).json({
            message:
                "Invalid authorization header."
        });

    }

    jwt.verify(
        token,
        JWT_SECRET,
        (error, user) => {

            if (error) {

                return res.status(403).json({
                    message:
                        "Invalid or expired patient token."
                });

            }

            if (
                user.account_type !==
                "patient"
            ) {

                return res.status(403).json({
                    message:
                        "Patient access only."
                });

            }

            req.patient =
                user;

            next();

        }
    );

}
// ==========================================
// DOCTORS API
// ==========================================

// GET ALL DOCTORS

async function requireDoctorManagementAccess(req, res, next) {

    const role =
        String(
            req.staffAccount?.role ||
            req.user?.role ||
            ""
        ).trim().toLowerCase();

    const isAdministrator =
        req.user?.isAdmin === true ||
        role === "admin";

    const isAllowedStaffRole =
        role === "staff";

    if (!isAdministrator && !isAllowedStaffRole) {

        return res.status(403).json({
            message:
                "Doctor management access required."
        });
    }

    next();
}

app.get("/api/doctors", async (req, res) => {

    try {

        const result = await pool.query(`
            SELECT
                id,
                name,
                specialty,
                email,
                phone,
                license_number,
                status,
                created_at
            FROM doctors
            ORDER BY id ASC
        `);

        res.json(result.rows);

    } catch (error) {

        console.error("Get doctors error:", error);

        res.status(500).json({
            message: "Failed to load doctors"
        });

    }

});


// ==========================================
// GET ONE DOCTOR
// ==========================================

app.get("/api/doctors/:id", async (req, res) => {

    try {

        const { id } = req.params;

        const result = await pool.query(
            `
            SELECT
                id,
                name,
                specialty,
                email,
                phone,
                license_number,
                status,
                created_at
            FROM doctors
            WHERE id = $1
            `,
            [id]
        );

        if (result.rows.length === 0) {

            return res.status(404).json({
                message: "Doctor not found"
            });

        }

        res.json(result.rows[0]);

    } catch (error) {

        console.error("Get doctor error:", error);

        res.status(500).json({
            message: "Failed to load doctor"
        });

    }

});


// ==========================================
// ADD DOCTOR
// ==========================================

app.post(
    "/api/doctors",
    authenticateToken,
    requireStaffAccount,
    requireDoctorManagementAccess,
    async (req, res) => {

    try {

        const {
            name,
            specialty,
            email,
            phone,
            license_number,
            status
        } = req.body;

        if (!name || !name.trim()) {

            return res.status(400).json({
                message: "Doctor name is required"
            });

        }

        const finalStatus =
            status && status.trim()
                ? status.trim()
                : "Active";

        const result = await pool.query(
            `
            INSERT INTO doctors
            (
                name,
                specialty,
                email,
                phone,
                license_number,
                status
            )
            VALUES
            ($1, $2, $3, $4, $5, $6)
            RETURNING
                id,
                name,
                specialty,
                email,
                phone,
                license_number,
                status,
                created_at
            `,
            [
                name.trim(),
                specialty?.trim() || null,
                email?.trim() || null,
                phone?.trim() || null,
                license_number?.trim() || null,
                finalStatus
            ]
        );

        res.status(201).json({
            message: "Doctor added successfully",
            doctor: result.rows[0]
        });

    } catch (error) {

        console.error("Add doctor error:", error);

        res.status(500).json({
            message: "Failed to add doctor"
        });

    }

});


// ==========================================
// UPDATE DOCTOR
// ==========================================

app.put(
    "/api/doctors/:id",
    authenticateToken,
    requireStaffAccount,
    requireDoctorManagementAccess,
    async (req, res) => {

    try {

        const { id } = req.params;

        const {
            name,
            specialty,
            email,
            phone,
            license_number,
            status
        } = req.body;

        if (!name || !name.trim()) {

            return res.status(400).json({
                message: "Doctor name is required"
            });

        }

        const result = await pool.query(
            `
            UPDATE doctors
            SET
                name = $1,
                specialty = $2,
                email = $3,
                phone = $4,
                license_number = $5,
                status = $6
            WHERE id = $7
            RETURNING
                id,
                name,
                specialty,
                email,
                phone,
                license_number,
                status,
                created_at
            `,
            [
                name.trim(),
                specialty?.trim() || null,
                email?.trim() || null,
                phone?.trim() || null,
                license_number?.trim() || null,
                status?.trim() || "Active",
                id
            ]
        );

        if (result.rows.length === 0) {

            return res.status(404).json({
                message: "Doctor not found"
            });

        }

        res.json({
            message: "Doctor updated successfully",
            doctor: result.rows[0]
        });

    } catch (error) {

        console.error("Update doctor error:", error);

        res.status(500).json({
            message: "Failed to update doctor"
        });

    }

});


// ==========================================
// ACTIVATE / DEACTIVATE DOCTOR
// ==========================================

app.patch(
    "/api/doctors/:id/status",
    authenticateToken,
    requireStaffAccount,
    requireDoctorManagementAccess,
    async (req, res) => {

    try {

        const { id } = req.params;

        const { status } = req.body;

        if (!status) {

            return res.status(400).json({
                message: "Status is required"
            });

        }

        const result = await pool.query(
            `
            UPDATE doctors
            SET status = $1
            WHERE id = $2
            RETURNING
                id,
                name,
                specialty,
                email,
                phone,
                license_number,
                status,
                created_at
            `,
            [
                status,
                id
            ]
        );

        if (result.rows.length === 0) {

            return res.status(404).json({
                message: "Doctor not found"
            });

        }

        res.json({
            message: "Doctor status updated successfully",
            doctor: result.rows[0]
        });

    } catch (error) {

        console.error("Doctor status error:", error);

        res.status(500).json({
            message: "Failed to update doctor status"
        });

    }

});


// ==========================================
// DELETE DOCTOR
// ==========================================

app.delete(
    "/api/doctors/:id",
    authenticateToken,
    requireStaffAccount,
    requireDoctorManagementAccess,
    async (req, res) => {

    try {

        const { id } = req.params;

        const result = await pool.query(
            `
            DELETE FROM doctors
            WHERE id = $1
            RETURNING id, name
            `,
            [id]
        );

        if (result.rows.length === 0) {

            return res.status(404).json({
                message: "Doctor not found"
            });

        }

        res.json({
            message: "Doctor deleted successfully",
            doctor: result.rows[0]
        });

    } catch (error) {

        console.error("Delete doctor error:", error);

        res.status(500).json({
            message: "Failed to delete doctor"
        });

    }

});

// ==========================================
// HELPER FUNCTION
// FIND OR CREATE PATIENT
// ==========================================


// ==========================================
// DOCTOR AVAILABILITY
// ==========================================

// GET DOCTOR AVAILABILITY
app.get("/api/doctors/:id/availability", async (req, res) => {

    try {

        const { id } = req.params;

        const result = await pool.query(
            `
            SELECT *
            FROM doctor_availability
            WHERE doctor_id = $1
            ORDER BY
                CASE day_of_week
                    WHEN 'Monday' THEN 1
                    WHEN 'Tuesday' THEN 2
                    WHEN 'Wednesday' THEN 3
                    WHEN 'Thursday' THEN 4
                    WHEN 'Friday' THEN 5
                    WHEN 'Saturday' THEN 6
                    WHEN 'Sunday' THEN 7
                    ELSE 8
                END,
                start_time
            `,
            [id]
        );

        res.json(result.rows);

    } catch (error) {

        console.error("Get doctor availability error:", error);

        res.status(500).json({
            message: "Failed to load doctor availability"
        });

    }

});


// ADD DOCTOR AVAILABILITY
app.post(
    "/api/doctors/:id/availability",
    authenticateToken,
    requireStaffAccount,
    requireDoctorManagementAccess,
    async (req, res) => {

    try {

        const { id } = req.params;

        const {
            day_of_week,
            start_time,
            end_time
        } = req.body;

        if (!day_of_week || !start_time || !end_time) {

            return res.status(400).json({
                message: "Day, start time and end time are required"
            });

        }

        if (start_time >= end_time) {

            return res.status(400).json({
                message: "End time must be later than start time"
            });

        }

        const doctor = await pool.query(
            `
            SELECT id
            FROM doctors
            WHERE id = $1
            `,
            [id]
        );

        if (doctor.rows.length === 0) {

            return res.status(404).json({
                message: "Doctor not found"
            });

        }

        const result = await pool.query(
            `
            INSERT INTO doctor_availability
            (
                doctor_id,
                day_of_week,
                start_time,
                end_time
            )
            VALUES ($1, $2, $3, $4)
            RETURNING *
            `,
            [
                id,
                day_of_week,
                start_time,
                end_time
            ]
        );

        res.status(201).json({
            message: "Doctor availability added successfully",
            availability: result.rows[0]
        });

    } catch (error) {

        console.error("Add doctor availability error:", error);

        res.status(500).json({
            message: "Failed to add doctor availability"
        });

    }

});


// DELETE DOCTOR AVAILABILITY
app.delete(
    "/api/doctors/:doctorId/availability/:availabilityId",
    authenticateToken,
    requireStaffAccount,
    requireDoctorManagementAccess,
    async (req, res) => {

    try {

        const {
            doctorId,
            availabilityId
        } = req.params;

        const result = await pool.query(
            `
            DELETE FROM doctor_availability
            WHERE id = $1
            AND doctor_id = $2
            RETURNING *
            `,
            [
                availabilityId,
                doctorId
            ]
        );

        if (result.rows.length === 0) {

            return res.status(404).json({
                message: "Availability record not found"
            });

        }

        res.json({
            message: "Doctor availability deleted successfully"
        });

    } catch (error) {

        console.error("Delete doctor availability error:", error);

        res.status(500).json({
            message: "Failed to delete doctor availability"
        });

    }

});


// ==========================================
// DOCTOR LEAVE DAYS
// ==========================================

// GET DOCTOR LEAVE DAYS
app.get("/api/doctors/:id/leave-days", async (req, res) => {

    try {

        const { id } = req.params;

        const result = await pool.query(
            `
            SELECT *
            FROM doctor_leave_days
            WHERE doctor_id = $1
            ORDER BY leave_date
            `,
            [id]
        );

        res.json(result.rows);

    } catch (error) {

        console.error("Get doctor leave days error:", error);

        res.status(500).json({
            message: "Failed to load doctor leave days"
        });

    }

});


// ADD DOCTOR LEAVE DAY
app.post(
    "/api/doctors/:id/leave-days",
    authenticateToken,
    requireStaffAccount,
    requireDoctorManagementAccess,
    async (req, res) => {

    try {

        const { id } = req.params;

        const {
            leave_date,
            reason
        } = req.body;

        if (!leave_date) {

            return res.status(400).json({
                message: "Leave date is required"
            });

        }

        const doctor = await pool.query(
            `
            SELECT id
            FROM doctors
            WHERE id = $1
            `,
            [id]
        );

        if (doctor.rows.length === 0) {

            return res.status(404).json({
                message: "Doctor not found"
            });

        }

        const result = await pool.query(
            `
            INSERT INTO doctor_leave_days
            (
                doctor_id,
                leave_date,
                reason
            )
            VALUES ($1, $2, $3)
            RETURNING *
            `,
            [
                id,
                leave_date,
                reason || null
            ]
        );

        res.status(201).json({
            message: "Doctor leave day added successfully",
            leaveDay: result.rows[0]
        });

    } catch (error) {

        console.error("Add doctor leave day error:", error);

        res.status(500).json({
            message: "Failed to add doctor leave day"
        });

    }

});


// DELETE DOCTOR LEAVE DAY
app.delete(
    "/api/doctors/:doctorId/leave-days/:leaveId",
    authenticateToken,
    requireStaffAccount,
    requireDoctorManagementAccess,
    async (req, res) => {

    try {

        const {
            doctorId,
            leaveId
        } = req.params;

        const result = await pool.query(
            `
            DELETE FROM doctor_leave_days
            WHERE id = $1
            AND doctor_id = $2
            RETURNING *
            `,
            [
                leaveId,
                doctorId
            ]
        );

        if (result.rows.length === 0) {

            return res.status(404).json({
                message: "Leave day not found"
            });

        }

        res.json({
            message: "Doctor leave day deleted successfully"
        });

    } catch (error) {

        console.error("Delete doctor leave day error:", error);

        res.status(500).json({
            message: "Failed to delete doctor leave day"
        });

    }

});

async function createOrUpdatePatient({
    name,
    email,
    phone
}) {

    if (!name) {
        return null;
    }

    const nameParts =
        name.trim().split(/\s+/);

    const firstName =
        nameParts.shift() || "";

    const lastName =
        nameParts.join(" ") || "Unknown";

    let existingPatient = null;

    // --------------------------------------
    // FIND BY EMAIL FIRST
    // --------------------------------------

    if (email) {

        const emailResult =
            await pool.query(
                `SELECT *
                 FROM patients
                 WHERE LOWER(email) = LOWER($1)
                 LIMIT 1`,
                [email]
            );

        if (emailResult.rows.length > 0) {
            existingPatient =
                emailResult.rows[0];
        }

    }

    // --------------------------------------
    // IF NOT FOUND, FIND BY PHONE
    // --------------------------------------

    if (!existingPatient && phone) {

        const phoneResult =
            await pool.query(
                `SELECT *
                 FROM patients
                 WHERE phone = $1
                 LIMIT 1`,
                [phone]
            );

        if (phoneResult.rows.length > 0) {
            existingPatient =
                phoneResult.rows[0];
        }

    }

    // --------------------------------------
    // UPDATE EXISTING PATIENT
    // --------------------------------------

    if (existingPatient) {

        const updatedResult =
            await pool.query(
                `UPDATE patients
                 SET
                    first_name = $1,
                    last_name = $2,
                    email = COALESCE($3, email),
                    phone = COALESCE($4, phone),
                    updated_at = CURRENT_TIMESTAMP
                 WHERE id = $5
                 RETURNING *`,
                [
                    firstName,
                    lastName,
                    email || null,
                    phone || null,
                    existingPatient.id
                ]
            );

        return updatedResult.rows[0];

    }

    // --------------------------------------
    // CREATE NEW PATIENT
    // --------------------------------------

    const result =
        await pool.query(
            `INSERT INTO patients
            (
                first_name,
                last_name,
                email,
                phone
            )
            VALUES
            (
                $1,
                $2,
                $3,
                $4
            )
            RETURNING *`,
            [
                firstName,
                lastName,
                email || null,
                phone || null
            ]
        );

    return result.rows[0];

}

// ==========================================
// 
// ALSO CREATES/UPDATES PATIENT
// ==========================================

app.post(
    "/api/appointments",
    optionalAuthenticatePatient,
    async (req, res) => {

        const client =
            await pool.connect();

        try {

            let {
    name,
    email,
    phone,
    address,
    doctor,
    appointment_date,
    appointment_time,
    reason,
    appointment_type,
    country_of_residence
} = req.body;
            const validAppointmentTypes = [
                "General consultation",
                "Follow-up consultation",
                "Specialist consultation",
                "Paediatric consultation",
                "Other"
            ];

            if (!validAppointmentTypes.includes(appointment_type)) {
                return res.status(400).json({
                    message: "Please select a valid appointment category."
                });
            }


/*
 * For an authenticated patient, use the verified
 * patient account instead of trusting personal
 * details supplied by the browser.
 */
if (req.patient?.id) {

    const authenticatedPatientResult =
        await client.query(
            `
            SELECT
                id,
                first_name,
                last_name,
                email,
                phone,
                address,
                
                country_of_residence
            FROM patients
            WHERE id = $1
            LIMIT 1
            `,
            [req.patient.id]
        );

    if (
        authenticatedPatientResult.rows.length === 0
    ) {
        return res.status(404).json({
            message:
                "Authenticated patient record not found."
        });
    }

    const authenticatedPatient =
        authenticatedPatientResult.rows[0];

    name =
        `${authenticatedPatient.first_name || ""} ${authenticatedPatient.last_name || ""}`
            .trim();

    email =
        authenticatedPatient.email || "";

    phone =
        authenticatedPatient.phone || "";
    address =
        String(authenticatedPatient.address || "").trim() || address || "";
    country_of_residence =
        String(authenticatedPatient.country_of_residence || "").trim() || country_of_residence || "";
}

            if (
                !name ||
                !email ||
                !doctor ||
                !appointment_date ||
                !appointment_time
            ) {

                return res.status(400).json({
                    message:
                        "Name, email, doctor, date and time are required"
                });

            }

            address = typeof address === "string" ? address.trim() : "";

            const normalizedCountry =
                normalizeCountryOfResidence(country_of_residence);

            if (!normalizedCountry) {
                return res.status(400).json({
                    message: "Please provide a valid country of residence."
                });
            }

            country_of_residence = normalizedCountry;

            // ----------------------------------
            // VALIDATE DOCTOR SCHEDULE
            // ----------------------------------

            const doctorResult =
                await client.query(
                    `
                    SELECT
                        id,
                        name,
                        status
                    FROM doctors
                    WHERE LOWER(TRIM(name)) =
                          LOWER(TRIM($1))
                    LIMIT 1
                    `,
                    [doctor]
                );

            if (doctorResult.rows.length === 0) {

                return res.status(400).json({
                    message:
                        "Selected doctor was not found."
                });

            }

            const selectedDoctor =
                doctorResult.rows[0];

            if (
                String(selectedDoctor.status || "")
                    .toLowerCase() !== "active"
            ) {

                return res.status(400).json({
                    message:
                        "This doctor is currently inactive."
                });

            }

            // Check doctor leave
            const leaveResult =
                await client.query(
                    `
                    SELECT id
                    FROM doctor_leave_days
                    WHERE doctor_id = $1
                    AND leave_date = $2::date
                    LIMIT 1
                    `,
                    [
                        selectedDoctor.id,
                        appointment_date
                    ]
                );

            if (leaveResult.rows.length > 0) {

                return res.status(400).json({
                    message:
                        "This doctor is on leave on the selected date."
                });

            }

            // Check weekly availability
            const availabilityResult =
                await client.query(
                    `
                    SELECT
                        id,
                        start_time,
                        end_time
                    FROM doctor_availability
                    WHERE doctor_id = $1
                    AND LOWER(day_of_week) =
                        LOWER(
                            TO_CHAR(
                                $2::date,
                                'FMDay'
                            )
                        )
                    LIMIT 1
                    `,
                    [
                        selectedDoctor.id,
                        appointment_date
                    ]
                );

            if (availabilityResult.rows.length === 0) {

                return res.status(400).json({
                    message:
                        "This doctor is not available on the selected date."
                });

            }

            const availability =
                availabilityResult.rows[0];

            // Check appointment time
            const timeCheck =
                await client.query(
                    `
                    SELECT
                        CASE
                            WHEN $1::time >= $2::time
                             AND $1::time <= $3::time
                            THEN true
                            ELSE false
                        END AS valid
                    `,
                    [
                        appointment_time,
                        availability.start_time,
                        availability.end_time
                    ]
                );

            if (!timeCheck.rows[0].valid) {

                return res.status(400).json({
                    message:
                        "Selected time is outside the doctor's available hours."
                });

            }

            // Prevent double booking
            const existingAppointment =
                await client.query(
                    `
                    SELECT id
                    FROM appointments
                    WHERE doctor = $1
                    AND appointment_date = $2::date
                    AND appointment_time::time = $3::time
                    AND COALESCE(status, 'Pending')
                        NOT IN ('Cancelled', 'Canceled')
                    LIMIT 1
                    `,
                    [
                        doctor,
                        appointment_date,
                        appointment_time
                    ]
                );

            if (existingAppointment.rows.length > 0) {

                return res.status(409).json({
                    message:
                        "This appointment time is already booked."
                });

            }
            await client.query("BEGIN");

            // ----------------------------------
            // CREATE OR UPDATE PATIENT
            // ----------------------------------

            let patient = null;

            // Authenticated patients must retain their verified patient record.
            if (req.patient?.id) {
                const authenticatedPatientRecord =
                    await client.query(
                        `SELECT *
                         FROM patients
                         WHERE id = $1
                         LIMIT 1`,
                        [req.patient.id]
                    );

                if (authenticatedPatientRecord.rows.length === 0) {
                    await client.query("ROLLBACK");
                    return res.status(404).json({
                        message: "Authenticated patient record not found."
                    });
                }

                patient = authenticatedPatientRecord.rows[0];
            }

            const nameParts =
                name.trim().split(/\s+/);

            const firstName =
                nameParts.shift() || "";

            const lastName =
                nameParts.join(" ") || "Unknown";

            // Find patient by email
            if (!patient) {
            const patientByEmail =
                await client.query(
                    `SELECT *
                     FROM patients
                     WHERE LOWER(email) = LOWER($1)
                     LIMIT 1`,
                    [email]
                );

            if (patientByEmail.rows.length > 0) {

                patient =
                    patientByEmail.rows[0];

            }

            }

            // If not found by email, try phone
            if (!patient && phone) {

                const patientByPhone =
                    await client.query(
                        `SELECT *
                         FROM patients
                         WHERE phone = $1
                         LIMIT 1`,
                        [phone]
                    );

                if (patientByPhone.rows.length > 0) {

                    patient =
                        patientByPhone.rows[0];

                }

            }

            // Update existing patient
            if (patient) {

                const updatedPatient =
                    await client.query(
                        `UPDATE patients
                         SET
                            first_name = $1,
                            last_name = $2,
                            email = COALESCE($3, email),
                            phone = COALESCE($4, phone),
                            address = COALESCE(NULLIF(BTRIM(address), ''), $5),
                            country_of_residence = COALESCE(NULLIF(BTRIM(country_of_residence), ''), $6),
                            updated_at = CURRENT_TIMESTAMP
                         WHERE id = $7
                         RETURNING *`,
                        [
                            firstName,
                            lastName,
                            email || null,
                            phone || null,
                            address || null,
                            country_of_residence,
                            patient.id
                        ]
                    );

                patient =
                    updatedPatient.rows[0];

            } else {

                // Create new patient
                const newPatient =
                    await client.query(
                        `INSERT INTO patients
                        (
                            first_name,
                            last_name,
                            email,
                            phone,
                            address,
                            country_of_residence
                        )
                        VALUES
                        (
                            $1,
                            $2,
                            $3,
                            $4,
                            $5,
                            $6
                        )
                        RETURNING *`,
                        [
                            firstName,
                            lastName,
                            email || null,
                            phone || null,
                            address || null,
                            country_of_residence
                        ]
                    );

                patient =
                    newPatient.rows[0];

            }

// ==========================================
// CREATE APPOINTMENT
// LINK APPOINTMENT TO PATIENT + DOCTOR + VIDEO
// ==========================================

const meetingRoom = generateMeetingRoom();

const appointmentResult =
    await client.query(
        `INSERT INTO appointments
        (
            name,
            email,
            phone,
            doctor,
            doctor_id,
            appointment_date,
            appointment_time,
            reason,
            patient_id,
            meeting_room,
            meeting_provider,
            appointment_type
        )
        VALUES
        (
            $1,
            $2,
            $3,
            $4,
            $5,
            $6,
            $7,
            $8,
            $9,
            $10,
            $11,
            $12
        )
        RETURNING *`,
        [
            name,
            email,
            phone,
            selectedDoctor.name,
            selectedDoctor.id,
            appointment_date,
            appointment_time,
            reason,
            patient.id,
            meetingRoom,
            "livekit",
            appointment_type
        ]
    );

                                // CREATE PENDING PAYMENT AND SECURE GUEST PAYMENT LINK
                const appointment = appointmentResult.rows[0];

                const paymentCountry =
                    normalizeCountryOfResidence(patient.country_of_residence);

                const isGhanaianPayment = paymentCountry === "Ghana";
                const paymentAmount = isGhanaianPayment ? "100.00" : "100.00";
                const paymentCurrency = isGhanaianPayment ? "GHS" : "CAD";
                const paymentProvider = isGhanaianPayment ? "mtn_momo" : "stripe";
                const paymentMethod = isGhanaianPayment ? "mobile_money" : "card";

                const paymentResult = await client.query(
                    `INSERT INTO payments
                    (
                        patient_id,
                        appointment_id,
                        amount,
                        currency,
                        payment_method,
                        payment_provider,
                        status,
                        description
                    )
                    VALUES ($1, $2, $3, $4, $5, $6, 'Pending', $7)
                    RETURNING id, amount, currency, payment_provider, status`,
                    [
                        patient.id,
                        appointment.id,
                        paymentAmount,
                        paymentCurrency,
                        paymentMethod,
                        paymentProvider,
                        "Appointment payment"
                    ]
                );

                const guestPaymentToken =
                    crypto.randomBytes(32).toString("hex");

                const guestPaymentTokenHash =
                    crypto.createHash("sha256")
                        .update(guestPaymentToken)
                        .digest("hex");

                const guestPaymentExpiry =
                    new Date(Date.now() + 24 * 60 * 60 * 1000);

                await client.query(
                    `INSERT INTO appointment_payment_links
                    (
                        appointment_id,
                        patient_id,
                        payment_id,
                        token_hash,
                        expires_at
                    )
                    VALUES ($1, $2, $3, $4, $5)`,
                    [
                        appointment.id,
                        patient.id,
                        paymentResult.rows[0].id,
                        guestPaymentTokenHash,
                        guestPaymentExpiry
                    ]
                );

                const frontendBaseUrl =
                    (process.env.FRANTETT_FRONTEND_URL ||
                     `${req.protocol}://${req.get("host")}`)
                        .replace(/\/+$/, "");

                const guestPaymentUrl =
                    `${frontendBaseUrl}/guest-payment.html?token=${encodeURIComponent(guestPaymentToken)}`;
await client.query("COMMIT");

            console.log("New Patient:");
            console.log(patient);

            console.log("New Appointment:");
            console.log(appointmentResult.rows[0]);

            res.json({
                message:
                    "Appointment saved successfully!",
                appointment:
                    appointmentResult.rows[0],
                patient:
                    patient,
                payment: {
                    id: paymentResult.rows[0].id,
                    amount: paymentResult.rows[0].amount,
                    currency: paymentResult.rows[0].currency,
                    provider: paymentResult.rows[0].payment_provider,
                    status: paymentResult.rows[0].status
                },
                payment_url: guestPaymentUrl
            });

        } catch (error) {

            await client.query("ROLLBACK");

            console.error(
                "Error saving appointment:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to save appointment"
            });

        } finally {

            if (client) {
                client.release();
            }

        }

    }
);


// ==========================================
// GUEST PAYMENT - GET PAYMENT DETAILS
// ==========================================
async function isMatchingPatientSession(req, paymentPatientId) {
    try {
        const authorization = String(req.get("authorization") || "");
        const bearerMatch = authorization.match(/^Bearer\s+([^\s]+)$/i);

        if (!bearerMatch) return false;

        const user = await new Promise((resolve) => {
            jwt.verify(
                bearerMatch[1],
                JWT_SECRET,
                (error, decoded) => resolve(error ? null : decoded)
            );
        });

        if (!user || user.account_type !== "patient") return false;

        const sessionPatientId = Number(user.id);
        const ownerPatientId = Number(paymentPatientId);

        if (
            !Number.isSafeInteger(sessionPatientId) ||
            sessionPatientId <= 0 ||
            !Number.isSafeInteger(ownerPatientId) ||
            ownerPatientId <= 0
        ) {
            return false;
        }

        return sessionPatientId === ownerPatientId;
    } catch {
        return false;
    }
}
app.get("/api/guest-payments/:token", async (req, res) => {
    try {
        const token = String(req.params.token || "").trim();

        if (!/^[a-f0-9]{64}$/i.test(token)) {
            return res.status(400).json({
                error: "Invalid payment link."
            });
        }

        const tokenHash = crypto
            .createHash("sha256")
            .update(token)
            .digest("hex");

        const result = await pool.query(
            `
            SELECT
                l.id AS link_id,
                l.expires_at,
                p.id AS payment_id,
                p.patient_id,
                p.amount,
                p.currency,
                p.payment_provider,
                p.status,
                pt.phone
            FROM appointment_payment_links l
            INNER JOIN payments p
                ON p.id = l.payment_id
               AND p.patient_id = l.patient_id
               AND p.appointment_id = l.appointment_id
            INNER JOIN appointments a
                ON a.id = l.appointment_id
               AND a.patient_id = l.patient_id
            INNER JOIN patients pt
                ON pt.id = l.patient_id
            WHERE l.token_hash = $1
              AND l.used_at IS NULL
              AND l.expires_at > CURRENT_TIMESTAMP
            LIMIT 1
            `,
            [tokenHash]
        );

        if (result.rows.length !== 1) {
            return res.status(404).json({
                error: "This payment link is invalid, expired or already used."
            });
        }

        const payment = result.rows[0];
        const phone = String(payment.phone || "").replace(/\s+/g, "");
        const phoneMasked = phone.length > 4
            ? "*".repeat(Math.min(phone.length - 4, 12)) + phone.slice(-4)
            : (phone ? "****" : "");

        return res.json({
            payment: {
                amount: payment.amount,
                currency: String(payment.currency || "").toUpperCase(),
                provider: payment.payment_provider,
                status: payment.status,
                is_matching_patient: await isMatchingPatientSession(req, payment.patient_id),
                phone_masked: phoneMasked,
                requires_phone_confirmation:
                    payment.payment_provider === "mtn_momo",
                can_pay: payment.status === "Pending"
            }
        });

    } catch (error) {
        console.error("Guest payment details error:", error.message);

        return res.status(500).json({
            error: "Unable to retrieve payment details."
        });
    }
});
// ==========================================
app.get("/api/guest-payments/:token/mtn-confirmation", async (req, res) => {
    try {
        const token = String(req.params.token || "").trim();

        if (!/^[a-f0-9]{64}$/i.test(token)) {
            return res.status(400).json({
                error: "Invalid payment link."
            });
        }

        const tokenHash = crypto
            .createHash("sha256")
            .update(token)
            .digest("hex");

        const result = await pool.query(
            `
            SELECT
                l.id AS link_id,
                l.used_at,
                l.expires_at,
                p.id AS payment_id,
                p.patient_id,
                p.appointment_id,
                p.amount,
                p.currency,
                p.payment_provider,
                p.status,
                p.provider_payment_id
            FROM appointment_payment_links l
            INNER JOIN payments p
                ON p.id = l.payment_id
               AND p.patient_id = l.patient_id
               AND p.appointment_id = l.appointment_id
            INNER JOIN appointments a
                ON a.id = l.appointment_id
               AND a.patient_id = l.patient_id
            INNER JOIN patients pt
                ON pt.id = l.patient_id
            WHERE l.token_hash = $1
            LIMIT 1
            `,
            [tokenHash]
        );

        if (result.rows.length !== 1) {
            return res.status(404).json({
                error: "Payment link not found."
            });
        }

        const payment = result.rows[0];

        if (
            payment.payment_provider !== "mtn_momo" ||
            String(payment.currency).toUpperCase() !== "GHS" ||
            Number(payment.amount) !== 100
        ) {
            return res.status(400).json({
                error: "This is not a valid MTN MoMo payment."
            });
        }

        return res.json({
            payment: {
                id: payment.payment_id,
                status: payment.status,
                amount: payment.amount,
                currency: String(payment.currency).toUpperCase(),
                provider: payment.payment_provider
            },
            is_matching_patient: await isMatchingPatientSession(
                req,
                payment.patient_id
            )
        });

    } catch (error) {
        console.error("Guest MTN confirmation error:", error.message);

        return res.status(500).json({
            error: "Unable to verify the MTN MoMo payment."
        });
    }
});
// GET ALL APPOINTMENTS
// STAFF ONLY
// ==========================================

async function requireAppointmentCollectionAccess(req, res, next) {

    const role =
        String(
            req.staffAccount?.role ||
            req.user?.role ||
            ""
        )
            .trim()
            .toLowerCase();

    const isAdministrator =
        req.user?.isAdmin === true ||
        role === "admin";

    const isAllowedStaffRole =
        role === "staff" ||
        role === "nurse";

    const isDoctor =
        role === "doctor";

    if (
        !isAdministrator &&
        !isAllowedStaffRole &&
        !isDoctor
    ) {

        return res.status(403).json({
            message:
                "Appointment collection access required."
        });
    }

    next();

}

app.get(
    "/api/appointments",
    authenticateToken,
    requireStaffAccount,
    requireAppointmentCollectionAccess,
    async (req, res) => {

        try { 
            // ------------------------------------------
            // DOCTOR APPOINTMENT ACCESS
            // ------------------------------------------
            // Doctors only receive appointments assigned
            // to their linked Doctor profile.
            // Admin/Staff continue through the existing
            // appointment query below.
            // ------------------------------------------

            if (
                String(req.user?.role || "")
                    .trim()
                    .toLowerCase() ===
                "doctor"
            ) {

                const doctorResult =
                    await pool.query(
                        `
                        SELECT
                            d.id AS doctor_id,
                            d.status AS doctor_status
                        FROM doctors d
                        INNER JOIN users u
                            ON d.user_id = u.id
                        WHERE d.user_id = $1
                          AND LOWER(TRIM(u.role)) = 'doctor'
                          AND LOWER(TRIM(u.status)) = 'active'
                          AND LOWER(TRIM(d.status)) = 'active'
                        LIMIT 1
                        `,
                        [req.user.id]
                    );

                if (doctorResult.rows.length === 0) {

                    return res.status(403).json({
                        message:
                            "Active Doctor account is not linked to an active Doctor profile."
                    });

                }

                const doctorId =
                    doctorResult.rows[0].doctor_id;

                const doctorAppointments =
                    await pool.query(
                        `
                        SELECT
                            a.*,
                            p.first_name AS patient_first_name,
                            p.last_name AS patient_last_name,
                            p.email AS patient_email,
                            p.phone AS patient_phone,
                            p.date_of_birth AS patient_date_of_birth,
                            p.gender AS patient_gender,
                            p.address AS patient_address,
                            p.medical_history AS patient_medical_history,
                            p.allergies AS patient_allergies,
                            p.medications AS patient_medications,
                            p.notes AS patient_notes
                        FROM appointments a
                        LEFT JOIN patients p
                            ON a.patient_id = p.id
                        WHERE a.doctor_id = $1
                        ORDER BY a.created_at DESC
                        `,
                        [doctorId]
                    );

                return res.json(
                    doctorAppointments.rows
                );

            }


            const result =
                await pool.query(
                    `SELECT
    a.*,
    p.first_name AS patient_first_name,
    p.last_name AS patient_last_name,
    p.email AS patient_email,
    p.phone AS patient_phone,
    p.date_of_birth AS patient_date_of_birth,
    p.gender AS patient_gender,
    p.address AS patient_address,
    p.medical_history AS patient_medical_history,
    p.allergies AS patient_allergies,
    p.medications AS patient_medications,
    p.notes AS patient_notes
 FROM appointments a
 LEFT JOIN patients p
    ON a.patient_id = p.id
 ORDER BY a.created_at DESC`

                );

            res.json(
                result.rows
            );

        } catch (error) {

            console.error(
                "Error fetching appointments:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to fetch appointments"
            });

        }

    }
);

// ==========================================
// ==========================================
// EDIT APPOINTMENT
// STAFF ONLY
// ==========================================

app.put(
    "/api/appointments/:id",
    authenticateToken,
    requireRecordAccess({ resource: "appointment", mode: "write" }),
    async (req, res) => {

        const appointmentId =
            parseInt(req.params.id, 10);

        if (isNaN(appointmentId)) {

            return res.status(400).json({
                message: "Invalid appointment ID."
            });

        }

        const {
            patient_name,
            doctor,
            appointment_date,
            appointment_time,
            reason,
            status
        } = req.body;

        const validStatuses = [
            "Pending",
            "Confirmed",
            "Cancelled",
            "Completed"
        ];

        if (
            status &&
            !validStatuses.includes(status)
        ) {

            return res.status(400).json({
                message: "Invalid appointment status."
            });

        }

                try {

            const client =
                await pool.connect();

            try {

                await client.query("BEGIN");

                if (status === "Confirmed") {
                    const confirmationCheck = await client.query(
                        `
                        SELECT
                            appointment_type,
                            EXISTS (
                                SELECT 1
                                FROM payments
                                WHERE appointment_id = $1
                                  AND status = 'Paid'
                            ) AS has_paid_payment
                        FROM appointments
                        WHERE id = $1
                        FOR UPDATE
                        `,
                        [appointmentId]
                    );

                    if (confirmationCheck.rows.length > 0) {
                        const category = String(
                            confirmationCheck.rows[0].appointment_type || ""
                        ).trim();

                        const requiresPaymentBeforeConfirmation = [
                            "General consultation",
                            "Specialist consultation",
                            "Paediatric consultation"
                        ].includes(category);

                        if (
                            requiresPaymentBeforeConfirmation &&
                            !confirmationCheck.rows[0].has_paid_payment
                        ) {
                            await client.query("ROLLBACK");

                            return res.status(409).json({
                                message:
                                    "Payment must be completed before this appointment can be confirmed."
                            });
                        }
                    }
                }

                const appointmentResult =
                    await client.query(
                        `
                        UPDATE appointments

                        SET
                            doctor = $1,
                            appointment_date = $2,
                            appointment_time = $3,
                            reason = $4,
                            status = $5

                        WHERE id = $6

                        RETURNING *
                        `,
                        [
                            doctor || null,
                            appointment_date || null,
                            appointment_time || null,
                            reason || null,
                            status || "Pending",
                            appointmentId
                        ]
                    );

                if (
                    appointmentResult.rows.length === 0
                ) {

                    await client.query("ROLLBACK");

                    return res.status(404).json({
                        message:
                            "Appointment not found."
                    });

                }

                const appointment =
                    appointmentResult.rows[0];

                /*
                 * Update patient name when supplied.
                 */
                if (
                    typeof patient_name === "string" &&
                    patient_name.trim()
                ) {

                    const nameParts =
                        patient_name
                            .trim()
                            .split(/\s+/);

                    const firstName =
                        nameParts.shift();

                    const lastName =
                        nameParts.join(" ");

                    /*
                     * Update the linked patient record.
                     */
                    if (appointment.patient_id) {

                        await client.query(
                            `
                            UPDATE patients

                            SET
                                first_name = $1,
                                last_name = $2

                            WHERE id = $3
                            `,
                            [
                                firstName,
                                lastName || null,
                                appointment.patient_id
                            ]
                        );

                    }

                    /*
                     * Update the appointment's displayed name.
                     */
                    await client.query(
                        `
                        UPDATE appointments

                        SET name = $1

                        WHERE id = $2
                        `,
                        [
                            patient_name.trim(),
                            appointmentId
                        ]
                    );

                    appointment.name =
                        patient_name.trim();

                }

                await client.query("COMMIT");

                res.json({
                    message:
                        "Appointment updated successfully!",
                    appointment:
                        appointment
                });

            } catch (error) {

                await client.query("ROLLBACK");

                throw error;

            } finally {

                if (client) {
    client.release();
}

            }

        } catch (error) {

            console.error(
                "Error updating appointment:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to update appointment."
            });

        }

    }
);


// ==========================================
// UPDATE APPOINTMENT STATUS
// STAFF ONLY
// ==========================================

async function requireAppointmentStatusAccess(req, res, next) {

    const role =
        String(
            req.staffAccount?.role ||
            req.user?.role ||
            ""
        )
            .trim()
            .toLowerCase();

    const isAdministrator =
        req.user?.isAdmin === true ||
        role === "admin";

    const isAllowedStaffRole =
        role === "staff" ||
        role === "nurse";

    if (
        !isAdministrator &&
        !isAllowedStaffRole
    ) {

        return res.status(403).json({
            message:
                "Staff appointment status access required."
        });
    }

    return requireStaffAccount(
        req,
        res,
        next
    );
}
app.put(
    "/api/appointments/:id/status",
    authenticateToken,
    requireAppointmentStatusAccess,
    async (req, res) => {

        const appointmentId =
            parseInt(req.params.id, 10);

        const { status } =
            req.body;

        if (isNaN(appointmentId)) {

            return res.status(400).json({
                message:
                    "Invalid appointment ID."
            });

        }

        const validStatuses = [
            "Pending",
            "Confirmed",
            "Cancelled",
            "Completed"
        ];

        if (
            !status ||
            !validStatuses.includes(status)
        ) {

            return res.status(400).json({
                message:
                    "Invalid appointment status."
            });

        }

        try {

            const result =
                await pool.query(
                    `
                    UPDATE appointments

                    SET
                        status = $1

                    WHERE id = $2

                    RETURNING *
                    `,
                    [
                        status,
                        appointmentId
                    ]
                );

            if (
                result.rows.length === 0
            ) {

                return res.status(404).json({
                    message:
                        "Appointment not found."
                });

            }

            res.json({
                message:
                    "Appointment status updated successfully!",
                appointment:
                    result.rows[0]
            });

        } catch (error) {

            console.error(
                "Error updating appointment status:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to update appointment status."
            });

        }

    }
);


// ==========================================
// GET SINGLE APPOINTMENT
// STAFF ONLY
// ==========================================

app.get(
    "/api/appointments/:id",
    authenticateToken,
    requireRecordAccess({ resource: "appointment", mode: "read" }),
    async (req, res) => {

        try {

            const { id } =
                req.params;

            const result =
                await pool.query(
                    `SELECT
                        id,
                        patient_id,
                        name,
                        email,
                        phone,
                        doctor,
                        appointment_date,
                        appointment_time,
                        reason,
                        status,
                        created_at
                     FROM appointments
                     WHERE id = $1`,
                    [id]
                );

            if (
                result.rows.length === 0
            ) {

                return res.status(404).json({
                    message:
                        "Appointment not found"
                });

            }

            res.json(
                result.rows[0]
            );

        } catch (error) {

            console.error(
                "Error fetching appointment:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to fetch appointment"
            });

        }

    }
);


// ==========================================
// DELETE APPOINTMENT
// STAFF ONLY
// ==========================================

app.delete(
    "/api/appointments/:id",
    authenticateToken,
    requireRecordAccess({ resource: "appointment", mode: "delete" }),
    async (req, res) => {

                try {

            const { id } =
                req.params;

            const result =
                await pool.query(
                    `DELETE FROM appointments
                     WHERE id = $1
                     RETURNING *`,
                    [id]
                );

            if (
                result.rows.length === 0
            ) {

                return res.status(404).json({
                    message:
                        "Appointment not found"
                });

            }

            res.json({
                message:
                    "Appointment deleted successfully!",
                appointment:
                    result.rows[0]
            });

        } catch (error) {

            console.error(
                "Error deleting appointment:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to delete appointment"
            });

        }

    }
);

// ==========================================
// ==========================================
// PATIENT APPOINTMENT CANCELLATION
// PATIENT ONLY
// ==========================================

app.post(
    "/api/patient/appointments/:id/cancel",
    authenticatePatient,
    async (req, res) => {

        try {

            const appointmentId =
                parseInt(req.params.id, 10);

            if (isNaN(appointmentId)) {

                return res.status(400).json({
                    message:
                        "Invalid appointment ID."
                });

            }

            const patientId =
                req.patient.id;

            const result =
                await pool.query(
                    `
                    UPDATE appointments
                    SET
                        status = 'Cancelled'
                    WHERE id = $1
                    AND patient_id = $2
                    AND COALESCE(status, 'Pending')
                        IN ('Pending', 'Confirmed')
                    RETURNING *
                    `,
                    [
                        appointmentId,
                        patientId
                    ]
                );

            if (result.rows.length === 0) {

                return res.status(404).json({
                    message:
                        "Appointment not found, does not belong to you, or cannot be cancelled."
                });

            }

            res.json({
                message:
                    "Appointment cancelled successfully.",
                appointment:
                    result.rows[0]
            });

        } catch (error) {

            console.error(
                "Patient appointment cancellation error:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to cancel appointment."
            });

        }

    }
);


// ==========================================
// PATIENT RECORDS
// GET ALL PATIENTS
// STAFF ONLY
// ==========================================

app.get(
    "/api/patients",
    authenticateToken,
    requirePatientListAccess,
    async (req, res) => {

        try {

            let result;

            if (
                String(req.user.role || "")
                    .trim()
                    .toLowerCase() === "doctor"
            ) {

                result =
                    await pool.query(
                        `
                        SELECT DISTINCT p.*
                        FROM patients p
                        INNER JOIN appointments a
                            ON a.patient_id = p.id
                        WHERE a.doctor_id = $1
                        ORDER BY p.created_at DESC
                        `,
                        [req.doctorAccount.doctor_id]
                    );

            } else {

                result =
                    await pool.query(
                        `SELECT *
                         FROM patients
                         ORDER BY created_at DESC`
                    );
            }

            res.json(
                result.rows
            );

        } catch (error) {

            console.error(
                "Error fetching patients:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to fetch patients"
            });

        }

    }
);

// ==========================================
// GET SINGLE PATIENT
// STAFF ONLY
// ==========================================

app.get(
    "/api/patients/:id",
    authenticateToken,
    requireRecordAccess({ patientParam: "id", mode: "read" }),
    async (req, res) => {

        try {

            const { id } =
                req.params;

            const result =
                await pool.query(
                    `SELECT *
                     FROM patients
                     WHERE id = $1`,
                    [id]
                );

            if (
                result.rows.length === 0
            ) {

                return res.status(404).json({
                    message:
                        "Patient not found"
                });

            }

            res.json(
                result.rows[0]
            );

        } catch (error) {

            console.error(
                "Error fetching patient:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to fetch patient"
            });

        }

    }
);

// ==========================================
// GET APPOINTMENT HISTORY FOR A PATIENT
// ==========================================

app.get(
    "/api/patients/:id/appointments",
    authenticateToken,
    requireRecordAccess({
        patientParam: "id",
        mode: "read"
    }),
    async (req, res) => {

        const patientId =
            parseInt(req.params.id, 10);

        if (isNaN(patientId)) {

            return res.status(400).json({
                message: "Invalid patient ID."
            });

        }

        try {

            let result;

            if (
                String(req.user.role || "")
                    .trim()
                    .toLowerCase() === "doctor"
            ) {

                result = await pool.query(
                    `
                    SELECT
                        id,
                        patient_id,
                        name,
                        email,
                        phone,
                        doctor,
                        appointment_date,
                        appointment_time,
                        reason,
                        appointment_type,
                        (
                            SELECT pay.id
                            FROM payments pay
                            WHERE pay.appointment_id = appointments.id
                            ORDER BY pay.created_at DESC, pay.id DESC
                            LIMIT 1
                        ) AS payment_id,
                        (
                            SELECT pay.status
                            FROM payments pay
                            WHERE pay.appointment_id = appointments.id
                            ORDER BY pay.created_at DESC, pay.id DESC
                            LIMIT 1
                        ) AS payment_status,
                        (
                            SELECT pay.payment_provider
                            FROM payments pay
                            WHERE pay.appointment_id = appointments.id
                            ORDER BY pay.created_at DESC, pay.id DESC
                            LIMIT 1
                        ) AS payment_provider,
                        (
                            SELECT pay.currency
                            FROM payments pay
                            WHERE pay.appointment_id = appointments.id
                            ORDER BY pay.created_at DESC, pay.id DESC
                            LIMIT 1
                        ) AS payment_currency,
                        (
                            SELECT pay.amount
                            FROM payments pay
                            WHERE pay.appointment_id = appointments.id
                            ORDER BY pay.created_at DESC, pay.id DESC
                            LIMIT 1
                        ) AS payment_amount,
                        (
                            SELECT (
                                pay.provider_payment_id IS NOT NULL
                                AND BTRIM(pay.provider_payment_id) <> ''
                            )
                            FROM payments pay
                            WHERE pay.appointment_id = appointments.id
                            ORDER BY pay.created_at DESC, pay.id DESC
                            LIMIT 1
                        ) AS has_provider_reference,
                        status,
                        created_at

                    FROM appointments

                    WHERE patient_id = $1
                      AND doctor_id = $2

                    ORDER BY
                        appointment_date DESC,
                        appointment_time DESC
                    `,
                    [patientId, req.doctorAccount.doctor_id]
                );

            } else {

                result = await pool.query(
                    `
                    SELECT
                        id,
                        patient_id,
                        name,
                        email,
                        phone,
                        doctor,
                        appointment_date,
                        appointment_time,
                        reason,
                        appointment_type,
                        (
                            SELECT pay.id
                            FROM payments pay
                            WHERE pay.appointment_id = appointments.id
                            ORDER BY pay.created_at DESC, pay.id DESC
                            LIMIT 1
                        ) AS payment_id,
                        (
                            SELECT pay.status
                            FROM payments pay
                            WHERE pay.appointment_id = appointments.id
                            ORDER BY pay.created_at DESC, pay.id DESC
                            LIMIT 1
                        ) AS payment_status,
                        (
                            SELECT pay.payment_provider
                            FROM payments pay
                            WHERE pay.appointment_id = appointments.id
                            ORDER BY pay.created_at DESC, pay.id DESC
                            LIMIT 1
                        ) AS payment_provider,
                        (
                            SELECT pay.currency
                            FROM payments pay
                            WHERE pay.appointment_id = appointments.id
                            ORDER BY pay.created_at DESC, pay.id DESC
                            LIMIT 1
                        ) AS payment_currency,
                        (
                            SELECT pay.amount
                            FROM payments pay
                            WHERE pay.appointment_id = appointments.id
                            ORDER BY pay.created_at DESC, pay.id DESC
                            LIMIT 1
                        ) AS payment_amount,
                        (
                            SELECT (
                                pay.provider_payment_id IS NOT NULL
                                AND BTRIM(pay.provider_payment_id) <> ''
                            )
                            FROM payments pay
                            WHERE pay.appointment_id = appointments.id
                            ORDER BY pay.created_at DESC, pay.id DESC
                            LIMIT 1
                        ) AS has_provider_reference,
                        status,
                        created_at

                    FROM appointments

                    WHERE patient_id = $1

                    ORDER BY
                        appointment_date DESC,
                        appointment_time DESC
                    `,
                    [patientId]
                );
            }

            res.json(result.rows);

        } catch (error) {

            console.error(
                "Error loading patient appointment history:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to load appointment history."
            });

        }

    }
);

// ==========================================
// CLINICAL CONSULTATION RECORDS
// ==========================================


// ==========================================
// GET ALL CONSULTATIONS FOR A PATIENT
// ==========================================

app.get(
    "/api/patients/:id/consultations",
    authenticateToken,
    requireRecordAccess({ patientParam: "id", mode: "read" }),
    async (req, res) => {

        const patientId =
            parseInt(req.params.id, 10);


        if (isNaN(patientId)) {

            return res.status(400).json({
                message: "Invalid patient ID."
            });

        }

        try {

    const result =
        await pool.query(
            `
            SELECT
    id,
    patient_id,
    appointment_id,
    doctor,
    consultation_date,

    blood_pressure,
    heart_rate,
    temperature,
    respiratory_rate,
    oxygen_saturation,
    weight,
    height,
    bmi,

    chief_complaint,
                        history_of_presenting_complaint,
                        past_medical_history,
                        drug_allergy_history,
                        family_history,
                        social_history,
                        systems_review,
                        summary,
                        examination,
                        investigations,
                        differential_diagnosis,
                        diagnosis,
                        management_plan,
                        treatment,


                        clinical_notes,
                        follow_up_date,

                        created_at,
                        updated_at

                    FROM consultations

                    WHERE patient_id = $1

                    ORDER BY
                        consultation_date DESC,
                        created_at DESC
                    `,
                    [patientId]
                );

            res.json(result.rows);

        } catch (error) {

            console.error(
                "Error loading consultations:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to load consultation records."
            });

        }

    }
);


// ==========================================
 // ==========================================
 // GET ALL CONSULTATIONS ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¾ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â STAFF WORKSPACE
 // ==========================================

 app.get(
     "/api/consultations",
     authenticateToken,
     requireStaffAccount,
     requireReportsCollectionAccess,
     async (req, res) => {

         try {

             const result = await pool.query(
                "SELECT " +
                "c.id, " +
                "c.patient_id, " +
                "c.appointment_id, " +
                "p.first_name AS patient_first_name, " +
                "p.last_name AS patient_last_name, " +
                "c.doctor, " +
                "c.consultation_date, " +
                "c.chief_complaint, " +
                "c.diagnosis, " +
                "c.treatment, " +
                "c.follow_up_date, " +
                "c.created_at, " +
                "c.updated_at " +
                "FROM consultations c " +
                "LEFT JOIN patients p ON c.patient_id = p.id " +
                "ORDER BY c.consultation_date DESC, c.created_at DESC"
            );

             res.json(result.rows);

         } catch (error) {

             console.error(
                 "Error loading all consultations:",
                 error
             );

             res.status(500).json({
                 message:
                     "Failed to load consultation records."
             });

         }

     }
 );

// GET ONE CONSULTATION
// ==========================================

app.get(
    "/api/consultations/:id",
    authenticateToken,
    requireStaffAccount,
    requireRecordAccess({
        resource: "consultation",
        mode: "read"
    }),
    async (req, res) => {

        const consultationId =
            parseInt(req.params.id, 10);

        if (isNaN(consultationId)) {

            return res.status(400).json({
                message:
                    "Invalid consultation ID."
            });

        }

        try {

            const result =
                await pool.query(
                    `
                    SELECT
                    id,
                     patient_id,
                     appointment_id,
                     doctor,
                      consultation_date,

                       blood_pressure,
                      heart_rate,
                     temperature,
                     respiratory_rate,
                     oxygen_saturation,
                    weight,
                     height,
                      bmi,

                        chief_complaint,
                        history_of_presenting_complaint,
                        past_medical_history,
                        drug_allergy_history,
                        family_history,
                        social_history,
                        systems_review,
                        summary,
                        examination,
                        investigations,
                        differential_diagnosis,
                        diagnosis,
                        management_plan,
                        treatment,


                        clinical_notes,
                        follow_up_date,

                        created_at,
                        updated_at

                    FROM consultations

                    WHERE id = $1
                    `,
                    [consultationId]
                );

            if (result.rows.length === 0) {

                return res.status(404).json({
                    message:
                        "Consultation not found."
                });

            }

            res.json(result.rows[0]);

        } catch (error) {

            console.error(
                "Error loading consultation:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to load consultation."
            });

        }

    }
);


// ==========================================
// CREATE CONSULTATION
// ==========================================

app.post(
    "/api/patients/:id/consultations",
    authenticateToken,
    requireRecordAccess({ patientParam: "id", mode: "write" }),
    async (req, res) => {

        const patientId =
            parseInt(req.params.id, 10);

        if (isNaN(patientId)) {

            return res.status(400).json({
                message:
                    "Invalid patient ID."
            });

        }

const {
    appointment_id,
    doctor,
    consultation_date,

    blood_pressure,
    heart_rate,
    temperature,
    respiratory_rate,
    oxygen_saturation,
    weight,
    height,
    bmi,

    chief_complaint,
            history_of_presenting_complaint,
            past_medical_history,
            drug_allergy_history,
            family_history,
            social_history,
            systems_review,
            summary,
            examination,
            investigations,
            differential_diagnosis,
            diagnosis,
            management_plan,
            treatment,


            clinical_notes,
            follow_up_date

        } = req.body;


        try {

            // ==================================
            // CHECK PATIENT
            // ==================================

            const patientResult =
                await pool.query(
                    `
                    SELECT id
                    FROM patients
                    WHERE id = $1
                    `,
                    [patientId]
                );


            if (
                patientResult.rows.length === 0
            ) {

                return res.status(404).json({
                    message:
                        "Patient not found."
                });

            }

// ==================================
// CHECK APPOINTMENT
// ==================================

if (appointment_id) {

const appointmentResult =
    await pool.query(
        `
        SELECT
            id,
            patient_id,
            doctor,
            appointment_date
        FROM appointments
        WHERE id = $1
        LIMIT 1
        `,
        [appointment_id]
    );

if (appointmentResult.rows.length === 0) {

    return res.status(404).json({
        message:
            "Appointment not found."
    });

}

const appointment =
    appointmentResult.rows[0];

if (
    Number(appointment.patient_id) !==
    Number(patientId)
) {

    return res.status(400).json({
        message:
            "Appointment does not belong to this patient."
    });

}

}
            // ==================================
            // CREATE CONSULTATION
            // ==================================

            const result =
                await pool.query(
                    `
                    INSERT INTO consultations (
    patient_id,
    appointment_id,
    doctor,
    consultation_date,

    blood_pressure,
    heart_rate,
    temperature,
    respiratory_rate,
    oxygen_saturation,
    weight,
    height,
    bmi,

    chief_complaint,
                        history_of_presenting_complaint,
                        past_medical_history,
                        drug_allergy_history,
                        family_history,
                        social_history,
                        systems_review,
                        summary,
                        examination,
                        investigations,
                        differential_diagnosis,
                        diagnosis,
                        management_plan,
                        treatment,


                        clinical_notes,
                        follow_up_date

                    )

                   VALUES (

    $1,
    $2,
    $3,
    $4,

    $5,
    $6,
    $7,
    $8,
    $9,
    $10,
    $11,
    $12,

    $13,
    $14,
    $15,
    $16,
    $17,
    $18,
    $19,
    $20,
    $21,

    $22,
    $23,
    $24,
    $25,
    $26,
    $27,
    $28

)

                    RETURNING *
                    `,
                  [
    patientId,
    appointment_id,
    doctor || null,
    consultation_date || null,

    blood_pressure || null,
    heart_rate || null,
    temperature || null,
    respiratory_rate || null,
    oxygen_saturation || null,
    weight || null,
    height || null,
    bmi || null,

    chief_complaint || null,
    history_of_presenting_complaint || null,
    past_medical_history || null,
    drug_allergy_history || null,
    family_history || null,
    social_history || null,
    systems_review || null,
    summary || null,
    examination || null,
    investigations || null,
    differential_diagnosis || null,
    diagnosis || null,
    management_plan || null,
    treatment || null,

    clinical_notes || null,
    follow_up_date || null
]
                );


            res.status(201).json({

                message:
                    "Consultation record created successfully.",

                consultation:
                    result.rows[0]

            });

        } catch (error) {

            console.error(
                "Error creating consultation:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to create consultation record."
            });

        }

    }
);


// ==========================================
// UPDATE CONSULTATION
// ==========================================

app.put(
    "/api/consultations/:id",
    authenticateToken,
    requireRecordAccess({
        resource: "consultation",
        mode: "write"
    }),
    async (req, res) => {

        const consultationId =
            parseInt(req.params.id, 10);

        if (isNaN(consultationId)) {

            return res.status(400).json({
                message:
                    "Invalid consultation ID."
            });

        }


        const {
    id,
patient_id,
appointment_id,
doctor,
consultation_date,

blood_pressure,
heart_rate,
temperature,
respiratory_rate,
oxygen_saturation,
weight,
height,
bmi,

            chief_complaint,
            history_of_presenting_complaint,
            past_medical_history,
            drug_allergy_history,
            family_history,
            social_history,
            systems_review,
            summary,
            examination,
            investigations,
            differential_diagnosis,
            diagnosis,
            management_plan,
            treatment,


            clinical_notes,
            follow_up_date

        } = req.body;
        try {

            const result =
                await pool.query(
                    `

                    UPDATE consultations

SET

    doctor = $1,
    consultation_date = $2,

    blood_pressure = $3,
    heart_rate = $4,
    temperature = $5,
    respiratory_rate = $6,
    oxygen_saturation = $7,
    weight = $8,
    height = $9,
    bmi = $10,

    chief_complaint = $11,
    history_of_presenting_complaint = $12,
    past_medical_history = $13,
    drug_allergy_history = $14,
    family_history = $15,
    social_history = $16,
    systems_review = $17,
    summary = $18,
    examination = $19,
    investigations = $20,
    differential_diagnosis = $21,
    diagnosis = $22,
    management_plan = $23,
    treatment = $24,

    clinical_notes = $25,
    follow_up_date = $26,

    updated_at = CURRENT_TIMESTAMP

WHERE id = $27
                    RETURNING *
                    `,
                    [

                        doctor || null,
consultation_date || null,

blood_pressure || null,
heart_rate || null,
temperature || null,
respiratory_rate || null,
oxygen_saturation || null,
weight || null,
height || null,
bmi || null,

chief_complaint || null,
history_of_presenting_complaint || null,
past_medical_history || null,
drug_allergy_history || null,
family_history || null,
social_history || null,
systems_review || null,
summary || null,
examination || null,
investigations || null,
differential_diagnosis || null,
diagnosis || null,
management_plan || null,
treatment || null,

clinical_notes || null,
follow_up_date || null,

consultationId

                    ]
                );


            if (
                result.rows.length === 0
            ) {

                return res.status(404).json({
                    message:
                        "Consultation not found."
                });

            }


            res.json({

                message:
                    "Consultation updated successfully.",

                consultation:
                    result.rows[0]

            });

        } catch (error) {

            console.error(
                "Error updating consultation:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to update consultation."
            });

        }

    }
);


// ==========================================
// DELETE CONSULTATION
// ==========================================

app.delete(
    "/api/consultations/:id",
    authenticateToken,
    requireRecordAccess({
        resource: "consultation",
        mode: "delete"
    }),
    async (req, res) => {

        const consultationId =
            parseInt(req.params.id, 10);

        if (isNaN(consultationId)) {

            return res.status(400).json({
                message:
                    "Invalid consultation ID."
            });

        }
        try {

            const result =
                await pool.query(
                    `
                    DELETE FROM consultations

                    WHERE id = $1

                    RETURNING id
                    `,
                    [consultationId]
                );


            if (
                result.rows.length === 0
            ) {

                return res.status(404).json({
                    message:
                        "Consultation not found."
                });

            }


            res.json({

                message:
                    "Consultation deleted successfully."

            });

        } catch (error) {

            console.error(
                "Error deleting consultation:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to delete consultation."
            });

        }

    }
);


// ==========================================
// CREATE PATIENT MANUALLY
// STAFF ONLY
// ==========================================

/*
 * PATIENT CREATION ACCESS
 * Authorized clinical staff may create patient records.
 * Doctors do not require an existing appointment because
 * this endpoint supports patients who could not book first.
 */
async function requirePatientCreationAccess(req, res, next) {

    if (!req.user || !req.user.id) {
        return res.status(401).json({
            message:
                "Authentication required."
        });
    }

    const role =
        String(req.user.role || "")
            .trim()
            .toLowerCase();

    const accountType =
        String(req.user.account_type || "")
            .trim()
            .toLowerCase();

    if (accountType === "patient") {
        return res.status(403).json({
            message:
                "Patient account cannot create patient records."
        });
    }

    /*
     * Doctors are allowed to create a new patient
     * without an existing appointment.
     */
    if (role === "doctor") {

        let verificationComplete = false;

        await requireDoctorAccount(
            req,
            res,
            () => {
                verificationComplete = true;
            }
        );

        if (!verificationComplete) {
            return;
        }

        return next();
    }

    /*
     * Other authorized clinical staff.
     */
    if (
        role !== "admin" &&
        role !== "staff" &&
        role !== "nurse"
    ) {
        return res.status(403).json({
            message:
                "Only authorized clinical staff can create patient records."
        });
    }

    await requireStaffAccount(
        req,
        res,
        next
    );
}
app.post(
    "/api/patients",
    authenticateToken,
    requirePatientCreationAccess,
    async (req, res) => {

        try {

            const {
                first_name,
                last_name,
                email,
                phone,
                date_of_birth,
                gender,
                address,
                medical_history,
                allergies,
                medications,
                notes
            } = req.body;

            if (
                !first_name ||
                !last_name
            ) {

                return res.status(400).json({
                    message:
                        "First name and last name are required"
                });

            }

            // Check for existing email
            if (email) {

                const existing =
                    await pool.query(
                        `SELECT id
                         FROM patients
                         WHERE LOWER(email) = LOWER($1)
                         LIMIT 1`,
                        [email]
                    );

                if (
                    existing.rows.length > 0
                ) {

                    return res.status(409).json({
                        message:
                            "A patient with this email already exists"
                    });

                }

            }

            const result =
                await pool.query(
                    `INSERT INTO patients
                    (
                        first_name,
                        last_name,
                        email,
                        phone,
                        date_of_birth,
                        gender,
                        address,
                        medical_history,
                        allergies,
                        medications,
                        notes
                    )
                    VALUES
                    (
                        $1,
                        $2,
                        $3,
                        $4,
                        $5,
                        $6,
                        $7,
                        $8,
                        $9,
                        $10,
                        $11
                    )
                    RETURNING *`,
                    [
                        first_name,
                        last_name,
                        email || null,
                        phone || null,
                        date_of_birth || null,
                        gender || null,
                        address || null,
                        medical_history || null,
                        allergies || null,
                        medications || null,
                        notes || null
                    ]
                );

            res.status(201).json({
                message:
                    "Patient created successfully!",
                patient:
                    result.rows[0]
            });

        } catch (error) {

            console.error(
                "Error creating patient:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to create patient"
            });

        }

    }
);

// ==========================================
// UPDATE PATIENT
// STAFF ONLY
// ==========================================

app.put(
    "/api/patients/:id",
    authenticateToken,
    requirePatientProfileWriteAccess,
    async (req, res) => {

        try {

            const { id } =
                req.params;

            const {
                first_name,
                last_name,
                email,
                phone,
                date_of_birth,
                gender,
                address,
                medical_history,
                allergies,
                medications,
                notes
            } = req.body;

            if (
                !first_name ||
                !last_name
            ) {

                return res.status(400).json({
                    message:
                        "First name and last name are required"
                });

            }

            const result =
                await pool.query(
                    `UPDATE patients
                     SET
                        first_name = $1,
                        last_name = $2,
                        email = $3,
                        phone = $4,
                        date_of_birth = $5,
                        gender = $6,
                        address = $7,
                        medical_history = $8,
                        allergies = $9,
                        medications = $10,
                        notes = $11,
                        updated_at = CURRENT_TIMESTAMP
                     WHERE id = $12
                     RETURNING *`,
                    [
                        first_name,
                        last_name,
                        email || null,
                        phone || null,
                        date_of_birth || null,
                        gender || null,
                        address || null,
                        medical_history || null,
                        allergies || null,
                        medications || null,
                        notes || null,
                        id
                    ]
                );

            if (
                result.rows.length === 0
            ) {

                return res.status(404).json({
                    message:
                        "Patient not found"
                });

            }

            res.json({
                message:
                    "Patient updated successfully!",
                patient:
                    result.rows[0]
            });

        } catch (error) {

            console.error(
                "Error updating patient:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to update patient"
            });

        }

    }
);

// ==========================================
// DELETE PATIENT
// STAFF ONLY
// ==========================================



async function requirePatientListAccess(req, res, next) {

    if (!req.user || !req.user.id) {
        return res.status(401).json({
            message: "Authentication required."
        });
    }

    const role = String(req.user.role || "").trim().toLowerCase();
    const accountType = String(req.user.account_type || "").trim().toLowerCase();

    if (accountType === "patient") {
        return res.status(403).json({
            message: "Patient list access is restricted."
        });
    }

    if (role === "doctor") {

        let verificationComplete = false;

        await requireDoctorAccount(
            req,
            res,
            () => {
                verificationComplete = true;
            }
        );

        if (!verificationComplete) {
            return;
        }

        return next();
    }

    if (role !== "admin" && role !== "staff" && role !== "nurse") {
        return res.status(403).json({
            message: "Only authorized clinical staff can access the patient list."
        });
    }

    await requireStaffAccount(req, res, next);
}

async function requirePatientDeletionStaff(req, res, next) {

    if (!req.user || !req.user.id) {
        return res.status(401).json({
            message: "Authentication required."
        });
    }

    const role = String(req.user.role || "").trim().toLowerCase();

    if (role !== "admin" && role !== "staff" && role !== "nurse") {
        return res.status(403).json({
            message: "Only authorized staff can delete patients."
        });
    }

    await requireStaffAccount(req, res, next);
}

app.delete(
    "/api/patients/:id",
    authenticateToken,
    requirePatientDeletionStaff,
    async (req, res) => {

        let client;

try {

    client = await pool.connect();

    const patientId = parseInt(req.params.id, 10);

            // ==================================
            // VALIDATE PATIENT ID
            // ==================================

            if (isNaN(patientId)) {

                return res.status(400).json({
                    message:
                        "Invalid patient ID."
                });

            }


            // ==================================
            // START TRANSACTION
            // ==================================

            await client.query("BEGIN");


            // ==================================
            // CHECK PATIENT EXISTS
            // ==================================

            const patientResult =
                await client.query(
                    `
                    SELECT *
                    FROM patients
                    WHERE id = $1
                    FOR UPDATE
                    `,
                    [patientId]
                );


            if (
                patientResult.rows.length === 0
            ) {

                await client.query("ROLLBACK");

                return res.status(404).json({
                    message:
                        "Patient not found."
                });

            }


// DELETE PATIENT ACCOUNT

await client.query(
`
DELETE FROM patient_accounts
WHERE patient_id = $1
`,
[patientId]
);

            // ==================================
            // DELETE CONSULTATIONS
            // ==================================

            await client.query(
                `
                DELETE FROM consultations
                WHERE patient_id = $1
                `,
                [patientId]
            );

            // DELETE PRESCRIPTIONS

await client.query(
`
DELETE FROM prescriptions
WHERE patient_id = $1
`,
[patientId]
);

            // ==================================
            // DELETE APPOINTMENTS
            // ==================================

            await client.query(
                `
                DELETE FROM appointments
                WHERE patient_id = $1
                `,
                [patientId]
            );


            // ==================================
            // DELETE PATIENT
            // ==================================

            const deleteResult =
                await client.query(
                    `
                    DELETE FROM patients
                    WHERE id = $1
                    RETURNING *
                    `,
                    [patientId]
                );


            if (
                deleteResult.rows.length === 0
            ) {

                await client.query("ROLLBACK");

                return res.status(404).json({
                    message:
                        "Patient could not be deleted."
                });

            }


            // ==================================
            // COMMIT TRANSACTION
            // ==================================

            await client.query("COMMIT");


            // ==================================
            // SUCCESS RESPONSE
            // ==================================

            res.json({

                message:
                    "Patient and associated records deleted successfully.",

                patient:
                    deleteResult.rows[0]

            });


        } catch (error) {

            // ==================================
            // ROLLBACK IF ERROR
            // ==================================

            try {

                await client.query("ROLLBACK");

            } catch (rollbackError) {

                console.error(
                    "Rollback error:",
                    rollbackError
                );

            }


            console.error(
                "Error deleting patient:",
                error
            );


            res.status(500).json({

                message:
                    "Failed to delete patient and associated records."

            });


        } finally {

            // ==================================
            // RELEASE DATABASE CONNECTION
            // ==================================

            if (client) {
    client.release();
}

        }

    }
);

// ==========================================
// PRESCRIPTION ROUTES
// ==========================================


// ==========================================
// GET PATIENT PRESCRIPTIONS
// ==========================================

app.get(
    "/api/patients/:id/prescriptions",
    authenticateToken,
    requireRecordAccess({ patientParam: "id", mode: "read" }),
    async (req, res) => {

        const patientId =
            parseInt(req.params.id, 10);

        if (isNaN(patientId)) {

            return res.status(400).json({
                message: "Invalid patient ID."
            });

        }

        try {

            const patientResult =
                await pool.query(
                    `
                    SELECT id
                    FROM patients
                    WHERE id = $1
                    `,
                    [patientId]
                );

            if (patientResult.rows.length === 0) {

                return res.status(404).json({
                    message: "Patient not found."
                });

            }

            const result =
                await pool.query(
                    `
                    SELECT
    p.id,
    p.patient_id,
    p.consultation_id,
    p.doctor,
    p.prescription_date,
    p.instructions,
    p.notes,
    p.created_at,
    p.updated_at,

                        COALESCE(
                            json_agg(
                                json_build_object(
                                    'id',
                                    pi.id,
                                    'medication_name',
                                    pi.medication_name,
                                    'dose',
                                    pi.dose,
                                    'route',
                                    pi.route,
                                    'frequency',
                                    pi.frequency,
                                    'duration',
                                    pi.duration,
                                    'quantity',
                                    pi.quantity
                                )
                                ORDER BY pi.id
                            ) FILTER (
                                WHERE pi.id IS NOT NULL
                            ),
                            json_build_array(
                                json_build_object(
                                    'id',
                                    NULL,
                                    'medication_name',
                                    p.medication_name,
                                    'dose',
                                    p.dose,
                                    'route',
                                    p.route,
                                    'frequency',
                                    p.frequency,
                                    'duration',
                                    p.duration,
                                    'quantity',
                                    p.quantity
                                )
                            )
                        ) AS medications

                    FROM prescriptions p

                    LEFT JOIN prescription_items pi
                        ON pi.prescription_id = p.id

                    WHERE p.patient_id = $1

                    GROUP BY
                        p.id

                    ORDER BY
                        p.prescription_date DESC,
                        p.created_at DESC
                    `,
                    [patientId]
                );

            res.json(result.rows);

        } catch (error) {

            console.error(
                "Error loading prescriptions:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to load prescription records."
            });

        }

    }
);

// ==========================================
// GET COMPLETE PATIENT TIMELINE
// STAFF ONLY
// ==========================================

app.get(
    "/api/patients/:id/timeline",
    authenticateToken,
    requireRecordAccess({
        patientParam: "id",
        mode: "read"
    }),
    async (req, res) => {
        try {
            const patientId = Number(req.params.id);

            const consultationsResult = await pool.query(
                `
                SELECT
                    id,
                    'consultation' AS type,
                    consultation_date AS event_date,
                    NULL AS event_time,
                    doctor,
                    COALESCE(
                        diagnosis,
                        chief_complaint,
                        'Clinical Consultation'
                    ) AS title,
                    NULL AS status,
                    created_at
                FROM consultations
                WHERE patient_id = $1
                `,
                [patientId]
            );

            const prescriptionsResult = await pool.query(
                `
                SELECT
                    id,
                    'prescription' AS type,
                    prescription_date AS event_date,
                    NULL AS event_time,
                    doctor,
                    COALESCE(
                        (
                            SELECT string_agg(
                                pi.medication_name,
                                ', '
                                ORDER BY pi.id
                            )
                            FROM prescription_items pi
                            WHERE pi.prescription_id = prescriptions.id
                        ),
                        medication_name,
                        'Prescription'
                    ) AS title,
                    NULL AS status,
                    created_at
                FROM prescriptions
                WHERE patient_id = $1
                `,
                [patientId]
            );

            const labRequestsResult = await pool.query(
                `
                SELECT
                    id,
                    'laboratory request' AS type,
                    request_date AS event_date,
                    NULL AS event_time,
                    requested_by AS doctor,
                    requested_tests AS title,
                    NULL AS status,
                    created_at
                FROM lab_requests
                WHERE patient_id = $1
                `,
                [patientId]
            );

            const labReportsResult = await pool.query(
                `
                SELECT
                    id,
                    'laboratory report' AS type,
                    result_date AS event_date,
                    NULL AS event_time,
                    recorded_by AS doctor,
                    test_name AS title,
                    status,
                    created_at
                FROM lab_reports
                WHERE patient_id = $1
                `,
                [patientId]
            );

            const timeline = [
                ...prescriptionsResult.rows,
                ...labReportsResult.rows,
                ...labRequestsResult.rows,
                ...consultationsResult.rows
            ];

            const timelineOrder = {
                consultation: 1,
                "laboratory request": 2,
                "laboratory report": 3,
                prescription: 4
            };

            timeline.sort((a, b) => {
                const orderA = timelineOrder[a.type] || 99;
                const orderB = timelineOrder[b.type] || 99;

                if (orderA !== orderB) {
                    return orderA - orderB;
                }

                const dateA = new Date(a.event_date || a.created_at);
                const dateB = new Date(b.event_date || b.created_at);

                return dateB - dateA;
            });

            res.json(timeline);
        } catch (error) {
            console.error("Health timeline error:", error);
            res.status(500).json({
                error: "Unable to load health timeline."
            });
        }
    }
);
// GET ONE PRESCRIPTION
// ==========================================

app.get(
    "/api/prescriptions/:id",
    authenticateToken,
    requireStaffAccount,
    requirePrescriptionPatientAccess,
    async (req, res) => {

        const prescriptionId =
            parseInt(req.params.id, 10);

        if (isNaN(prescriptionId)) {

            return res.status(400).json({
                message: "Invalid prescription ID."
            });

        }

        try {

            const result =
                await pool.query(
                    `
                    SELECT
                        p.id,
                        p.patient_id,
                        p.doctor,
                        p.prescription_date,
                        p.instructions,
                        p.notes,
                        p.created_at,
                        p.updated_at,

                        COALESCE(
                            json_agg(
                                json_build_object(
                                    'id', pi.id,
                                    'medication_name', pi.medication_name,
                                    'dose', pi.dose,
                                    'route', pi.route,
                                    'frequency', pi.frequency,
                                    'duration', pi.duration,
                                    'quantity', pi.quantity
                                )
                                ORDER BY pi.id
                            ) FILTER (
                                WHERE pi.id IS NOT NULL
                            ),
                            json_build_array(
                                json_build_object(
                                    'id', NULL,
                                    'medication_name', p.medication_name,
                                    'dose', p.dose,
                                    'route', p.route,
                                    'frequency', p.frequency,
                                    'duration', p.duration,
                                    'quantity', p.quantity
                                )
                            )
                        ) AS medications

                    FROM prescriptions p

                    LEFT JOIN prescription_items pi
                        ON pi.prescription_id = p.id

                    WHERE p.id = $1

                    GROUP BY p.id
                    `,
                    [prescriptionId]
                );

            if (result.rows.length === 0) {

                return res.status(404).json({
                    message: "Prescription not found."
                });

            }

            res.json(result.rows[0]);

        } catch (error) {

            console.error(
                "Error loading prescription:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to load prescription."
            });

        }

    }
);



// ==========================================
// CREATE PRESCRIPTION
// ==========================================

app.post(
    "/api/patients/:id/prescriptions",
    authenticateToken,
    requireRecordAccess({ patientParam: "id", mode: "write" }),
    async (req, res) => {

        const patientId =
            parseInt(req.params.id, 10);

        if (isNaN(patientId)) {

            return res.status(400).json({
                message: "Invalid patient ID."
            });

        }

        const {
            consultation_id,
            doctor,
            prescription_date,
            instructions,
            notes,
            items
        } = req.body;

        if (
            !Array.isArray(items) ||
            items.length === 0
        ) {

            return res.status(400).json({
                message:
                    "At least one medication is required."
            });

        }

        const validItems =
            items.filter(
                item =>
                    item &&
                    item.medication_name &&
                    item.medication_name.trim()
            );

        if (validItems.length === 0) {

            return res.status(400).json({
                message:
                    "At least one valid medication is required."
            });

        }

        const client =
            await pool.connect();

        try {

            await client.query("BEGIN");

            const patientResult =
                await client.query(
                    `
                    SELECT id
                    FROM patients
                    WHERE id = $1
                    `,
                    [patientId]
                );

            if (patientResult.rows.length === 0) {

                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Patient not found."
                });

            }

            const prescriptionResult =
                await client.query(
                    `
                    INSERT INTO prescriptions (
                        patient_id,
                        consultation_id,
                        doctor,
                        prescription_date,
                        instructions,
                        notes
                    )
                VALUES (
                    $1,
                    $2,
                    $3,
                    $4,
                    $5,
                    $6
                )
                    RETURNING *
                    `,
                    [
                        patientId,
                        consultation_id || null,
                        doctor || null,
                        prescription_date || null,
                        instructions || null,
                        notes || null
                    ]
                );

            const prescription =
                prescriptionResult.rows[0];

            const savedItems = [];

            for (
                const item of validItems
            ) {

                const itemResult =
                    await client.query(
                        `
                        INSERT INTO prescription_items (
                            prescription_id,
                            medication_name,
                            dose,
                            route,
                            frequency,
                            duration,
                            quantity
                        )
                        VALUES (
                            $1,
                            $2,
                            $3,
                            $4,
                            $5,
                            $6,
                            $7
                        )
                        RETURNING *
                        `,
                        [
                            prescription.id,
                            item.medication_name.trim(),
                            item.dose || null,
                            item.route || null,
                            item.frequency || null,
                            item.duration || null,
                            item.quantity || null
                        ]
                    );

                savedItems.push(
                    itemResult.rows[0]
                );
            }

            await client.query("COMMIT");

            res.status(201).json({
                message:
                    "Prescription created successfully.",
                prescription,
                items: savedItems
            });

        } catch (error) {

            await client.query("ROLLBACK");

            console.error(
                "Error creating prescription:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to create prescription."
            });

        } finally {

           if (client) {
    client.release();
}

        }

    }
);

// ==========================================
// UPDATE PRESCRIPTION
// ==========================================

app.put(
    "/api/prescriptions/:id",
    authenticateToken,
    requireStaffAccount,
    requirePrescriptionPatientAccess,
    async (req, res) => {

        const prescriptionId =
            parseInt(req.params.id, 10);

        if (isNaN(prescriptionId)) {

            return res.status(400).json({
                message: "Invalid prescription ID."
            });

        }

        const {
        consultation_id,
            doctor,
            prescription_date,
            instructions,
            notes,
            items
        } = req.body;

        if (
            !Array.isArray(items) ||
            items.length === 0
        ) {

            return res.status(400).json({
                message:
                    "At least one medication is required."
            });

        }

        const validItems =
            items.filter(
                item =>
                    item &&
                    item.medication_name &&
                    item.medication_name.trim()
            );

        if (validItems.length === 0) {

            return res.status(400).json({
                message:
                    "At least one valid medication is required."
            });

        }

        const client =
            await pool.connect();

        try {

            await client.query("BEGIN");

            const prescriptionResult =
                await client.query(
                    `
                    UPDATE prescriptions

                    SET
                        consultation_id = $1,
                        doctor = $2,
                        prescription_date = $3,
                        instructions = $4,
                        notes = $5,
                        updated_at = CURRENT_TIMESTAMP

                    WHERE id = $6

                    RETURNING *
                    `,
                    [
                        consultation_id || null,
                        doctor || null,
                        prescription_date || null,
                        instructions || null,
                        notes || null,
                        prescriptionId
                    ]
                );

            if (
                prescriptionResult.rows.length === 0
            ) {

                await client.query("ROLLBACK");

                return res.status(404).json({
                    message:
                        "Prescription not found."
                });

            }

            await client.query(
                `
                DELETE FROM prescription_items
                WHERE prescription_id = $1
                `,
                [prescriptionId]
            );

            const savedItems = [];

            for (const item of validItems) {

                const itemResult =
                    await client.query(
                        `
                        INSERT INTO prescription_items (
                            prescription_id,
                            medication_name,
                            dose,
                            route,
                            frequency,
                            duration,
                            quantity
                        )
                        VALUES (
                            $1,
                            $2,
                            $3,
                            $4,
                            $5,
                            $6,
                            $7
                        )
                        RETURNING *
                        `,
                        [
                            prescriptionId,
                            item.medication_name.trim(),
                            item.dose || null,
                            item.route || null,
                            item.frequency || null,
                            item.duration || null,
                            item.quantity || null
                        ]
                    );

                savedItems.push(
                    itemResult.rows[0]
                );

            }

            await client.query("COMMIT");

            res.json({
                message:
                    "Prescription updated successfully.",
                prescription:
                    prescriptionResult.rows[0],
                items:
                    savedItems
            });

        } catch (error) {

            await client.query("ROLLBACK");

            console.error(
                "Error updating prescription:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to update prescription."
            });

        } finally {

            if (client) {
    client.release();
}

        }

    }
);

// ==========================================
// DELETE PRESCRIPTION
// ==========================================

app.delete(
    "/api/prescriptions/:id",
    authenticateToken,
    requireStaffAccount,
    requirePrescriptionPatientAccess,
    async (req, res) => {

        const prescriptionId =
            parseInt(req.params.id, 10);

        if (isNaN(prescriptionId)) {
            return res.status(400).json({
                message: "Invalid prescription ID."
            });
        }

        let client;

        try {

            client = await pool.connect();

            await client.query("BEGIN");

            const prescriptionResult =
                await client.query(
                    `
                    SELECT *
                    FROM prescriptions
                    WHERE id = $1
                    FOR UPDATE
                    `,
                    [prescriptionId]
                );

            if (prescriptionResult.rows.length === 0) {

                await client.query("ROLLBACK");

                return res.status(404).json({
                    message: "Prescription not found."
                });
            }

            await client.query(
                `
                DELETE FROM prescription_items
                WHERE prescription_id = $1
                `,
                [prescriptionId]
            );

            const result =
                await client.query(
                    `
                    DELETE FROM prescriptions
                    WHERE id = $1
                    RETURNING *
                    `,
                    [prescriptionId]
                );

            await client.query("COMMIT");

            res.json({
                message: "Prescription deleted successfully.",
                prescription: result.rows[0]
            });

        } catch (error) {

            if (client) {
                try {
                    await client.query("ROLLBACK");
                } catch (rollbackError) {
                    console.error(
                        "Prescription delete rollback error:",
                        rollbackError
                    );
                }
            }

            console.error(
                "Error deleting prescription:",
                error
            );

            res.status(500).json({
                message: "Failed to delete prescription."
            });

        } finally {

            if (client) {
                client.release();
            }

        }

    }
);
// ==========================================
// CONTACT MESSAGES
// ==========================================

app.post(
    "/api/contact",
    async (req, res) => {

        try {

            const {
                name,
                email,
                subject,
                message
            } = req.body;

            if (
                !name ||
                !email ||
                !subject ||
                !message
            ) {

                return res.status(400).json({
                    message:
                        "Name, email, subject and message are required."
                });

            }

            const result =
                await pool.query(
                    `
                    INSERT INTO contact_messages
                    (
                        name,
                        email,
                        subject,
                        message
                    )
                    VALUES
                    (
                        $1,
                        $2,
                        $3,
                        $4
                    )
                    RETURNING *
                    `,
                    [
                        name.trim(),
                        email.trim(),
                        subject.trim(),
                        message.trim()
                    ]
                );

            res.status(201).json({

                message:
                    "Your message has been received successfully.",

                contact:
                    result.rows[0]

            });

        } catch (error) {

            console.error(
                "Error saving contact message:",
                error
            );

            res.status(500).json({

                message:
                    "Unable to send your message. Please try again."

            });

        }

    }
);

// ==========================================
// STAFF CONTACT MESSAGE MANAGEMENT
// ==========================================

// GET ALL CONTACT MESSAGES
app.get(
    "/api/contact",
    authenticateToken,
    requireContactMessageAccess,
    async (req, res) => {

        try {

            const result =
                await pool.query(
                    `
                    SELECT
                        id,
                        name,
                        email,
                        subject,
                        message,
                        status,
                        created_at
                    FROM contact_messages
                    ORDER BY created_at DESC
                    `
                );

            res.json({
                messages: result.rows
            });

        } catch (error) {

            console.error(
                "Error loading contact messages:",
                error
            );

            res.status(500).json({
                message:
                    "Unable to load contact messages."
            });

        }

    }
);


// GET SINGLE CONTACT MESSAGE
app.get(
    "/api/contact/:id",
    authenticateToken,
    requireContactMessageAccess,
    async (req, res) => {

        const contactId =
            parseInt(req.params.id, 10);

        if (isNaN(contactId)) {

            return res.status(400).json({
                message:
                    "Invalid contact message ID."
            });

        }

        try {

            const result =
                await pool.query(
                    `
                    SELECT
                        id,
                        name,
                        email,
                        subject,
                        message,
                        status,
                        created_at
                    FROM contact_messages
                    WHERE id = $1
                    `,
                    [contactId]
                );

            if (result.rows.length === 0) {

                return res.status(404).json({
                    message:
                        "Contact message not found."
                });

            }

            res.json({
                contact: result.rows[0]
            });

        } catch (error) {

            console.error(
                "Error loading contact message:",
                error
            );

            res.status(500).json({
                message:
                    "Unable to load contact message."
            });

        }

    }
);

// UPDATE CONTACT MESSAGE STATUS
app.patch(
    "/api/contact/:id/status",
    authenticateToken,
    requireContactMessageAccess,
    async (req, res) => {

        const contactId =
            parseInt(req.params.id, 10);

        const { status } = req.body;

        const allowedStatuses = [
            "New",
            "Read",
            "Replied"
        ];

        if (isNaN(contactId)) {

            return res.status(400).json({
                message:
                    "Invalid contact message ID."
            });

        }

        if (!allowedStatuses.includes(status)) {

            return res.status(400).json({
                message:
                    "Invalid status."
            });

        }

        try {

            const result =
                await pool.query(
                    `
                    UPDATE contact_messages

                    SET status = $1

                    WHERE id = $2

                    RETURNING *
                    `,
                    [
                        status,
                        contactId
                    ]
                );

            if (result.rows.length === 0) {

                return res.status(404).json({
                    message:
                        "Contact message not found."
                });

            }

            res.json({

                message:
                    "Contact message status updated successfully.",

                contact:
                    result.rows[0]

            });

        } catch (error) {

            console.error(
                "Error updating contact message status:",
                error
            );

            res.status(500).json({
                message:
                    "Unable to update contact message status."
            });

        }

    }
);


// DELETE CONTACT MESSAGE
app.delete(
    "/api/contact/:id",
    authenticateToken,
    requireContactMessageAccess,
    async (req, res) => {

        const contactId =
            parseInt(req.params.id, 10);

        if (isNaN(contactId)) {

            return res.status(400).json({
                message:
                    "Invalid contact message ID."
            });

        }

        try {

            const result =
                await pool.query(
                    `
                    DELETE FROM contact_messages

                    WHERE id = $1

                    RETURNING *
                    `,
                    [contactId]
                );

            if (result.rows.length === 0) {

                return res.status(404).json({
                    message:
                        "Contact message not found."
                });

            }

            res.json({

                message:
                    "Contact message deleted successfully.",

                contact:
                    result.rows[0]

            });

        } catch (error) {

            console.error(
                "Error deleting contact message:",
                error
            );

            res.status(500).json({
                message:
                    "Unable to delete contact message."
            });

        }

    }
);

// ============================================================
// EMR - VITAL SIGNS
// ============================================================

/* ============================================================
   FRANTETT-VITAL-SIGNS-AUTHORIZATION-V1
   Dedicated authorization for vital-sign records.
   ============================================================ */

async function requireVitalSignsPatientAccess(req, res, next) {

    try {

        let patientId = null;

        if (req.params.patientId !== undefined) {

            patientId = Number(req.params.patientId);

            if (!Number.isInteger(patientId) || patientId <= 0) {
                return res.status(400).json({
                    message: "Invalid patient ID."
                });
            }

        } else if (req.params.id !== undefined) {

            const vitalId = Number(req.params.id);

            if (!Number.isInteger(vitalId) || vitalId <= 0) {
                return res.status(400).json({
                    message: "Invalid vital signs ID."
                });
            }

            const vitalResult = await pool.query(
                `
                SELECT patient_id
                FROM vital_signs
                WHERE id = $1
                LIMIT 1
                `,
                [vitalId]
            );

            if (vitalResult.rows.length === 0) {
                return res.status(404).json({
                    message: "Vital signs record not found."
                });
            }

            patientId = Number(vitalResult.rows[0].patient_id);

        } else {

            return res.status(400).json({
                message: "Patient or vital signs ID is required."
            });
        }

        if (
            req.user &&
            req.user.account_type === "patient"
        ) {

            if (Number(req.user.id) !== patientId) {
                return res.status(403).json({
                    message:
                        "You are not authorized to access this patient's vital signs."
                });
            }

            req.authorizedPatientId = patientId;
            return next();
        }

        const userRole =
            String(req.user?.role || "")
                .trim()
                .toLowerCase();

        if (userRole === "doctor") {

            if (
                !req.doctorAccount ||
                !req.doctorAccount.doctor_id
            ) {

                let verificationComplete = false;

                await requireDoctorAccount(
                    req,
                    res,
                    () => {
                        verificationComplete = true;
                    }
                );

                if (!verificationComplete) {
                    return;
                }
            }

            const accessResult = await pool.query(
                `
                SELECT 1
                FROM appointments
                WHERE patient_id = $1
                  AND doctor_id = $2
                LIMIT 1
                `,
                [
                    patientId,
                    req.doctorAccount.doctor_id
                ]
            );

            if (accessResult.rows.length === 0) {
                return res.status(403).json({
                    message:
                        "You are not authorized to access this patient's vital signs."
                });
            }

            req.authorizedPatientId = patientId;
            return next();
        }

        await requireStaffAccount(
            req,
            res,
            () => {}
        );

        if (!req.staffAccount) {
            return;
        }

        req.authorizedPatientId = patientId;
        return next();

    } catch (error) {

        console.error(
            "Vital signs patient authorization error:",
            error
        );

        return res.status(500).json({
            message:
                "Unable to verify vital signs access."
        });
    }
}

async function requireVitalSignsClinicalAccess(req, res, next) {

    try {

        if (
            req.user &&
            req.user.account_type === "patient"
        ) {
            return res.status(403).json({
                message:
                    "Clinical staff access required."
            });
        }

        const userRole =
            String(req.user?.role || "")
                .trim()
                .toLowerCase();

        if (userRole === "doctor") {

            if (
                !req.doctorAccount ||
                !req.doctorAccount.doctor_id
            ) {

                let verificationComplete = false;

                await requireDoctorAccount(
                    req,
                    res,
                    () => {
                        verificationComplete = true;
                    }
                );

                if (!verificationComplete) {
                    return;
                }
            }

            let patientId = null;

            if (req.params.patientId !== undefined) {

                patientId = Number(req.params.patientId);

                if (!Number.isInteger(patientId) || patientId <= 0) {
                    return res.status(400).json({
                        message: "Invalid patient ID."
                    });
                }

            } else if (req.params.id !== undefined) {

                const vitalId = Number(req.params.id);

                if (!Number.isInteger(vitalId) || vitalId <= 0) {
                    return res.status(400).json({
                        message: "Invalid vital signs ID."
                    });
                }

                const vitalResult = await pool.query(
                    `
                    SELECT patient_id
                    FROM vital_signs
                    WHERE id = $1
                    LIMIT 1
                    `,
                    [vitalId]
                );

                if (vitalResult.rows.length === 0) {
                    return res.status(404).json({
                        message: "Vital signs record not found."
                    });
                }

                patientId = Number(vitalResult.rows[0].patient_id);
            }

            if (!patientId) {
                return res.status(400).json({
                    message:
                        "Patient or vital signs ID is required."
                });
            }

            const accessResult = await pool.query(
                `
                SELECT 1
                FROM appointments
                WHERE patient_id = $1
                  AND doctor_id = $2
                LIMIT 1
                `,
                [
                    patientId,
                    req.doctorAccount.doctor_id
                ]
            );

            if (accessResult.rows.length === 0) {
                return res.status(403).json({
                    message:
                        "You are not authorized to modify this patient's vital signs."
                });
            }

            req.authorizedPatientId = patientId;
            return next();
        }

        await requireStaffAccount(
            req,
            res,
            () => {}
        );

        if (!req.staffAccount) {
            return;
        }

        return next();

    } catch (error) {

        console.error(
            "Vital signs clinical authorization error:",
            error
        );

        return res.status(500).json({
            message:
                "Unable to verify vital signs clinical access."
        });
    }
}

// Get vital signs for a patient
app.get(
    "/api/patients/:patientId/vitals",
    authenticateToken,
    requireVitalSignsPatientAccess,
    async (req, res) => {
    try {
        const patientId = Number(req.params.patientId);

        if (!Number.isInteger(patientId) || patientId <= 0) {
            return res.status(400).json({
                message: "Invalid patient ID."
            });
        }

        const result = await pool.query(
            `
            SELECT
                id,
                patient_id,
                consultation_id,
                blood_pressure,
                heart_rate,
                temperature,
                respiratory_rate,
                oxygen_saturation,
                weight,
                height,
                bmi,
                recorded_by,
                recorded_at
            FROM vital_signs
            WHERE patient_id = $1
            ORDER BY recorded_at DESC
            `,
            [patientId]
        );

        res.json(result.rows);

    } catch (error) {
        console.error("Get vital signs error:", error);
        res.status(500).json({
            message: "Failed to load vital signs."
        });
    }
});


// Add vital signs
app.post(
    "/api/patients/:patientId/vitals",
    authenticateToken,
    requireVitalSignsClinicalAccess,
    async (req, res) => {
    try {
        const patientId = Number(req.params.patientId);

        if (!Number.isInteger(patientId) || patientId <= 0) {
            return res.status(400).json({
                message: "Invalid patient ID."
            });
        }

        const {
            consultation_id,
            blood_pressure,
            heart_rate,
            temperature,
            respiratory_rate,
            oxygen_saturation,
            weight,
            height,
            bmi,
            recorded_by
        } = req.body;

        const result = await pool.query(
            `
            INSERT INTO vital_signs (
                patient_id,
                consultation_id,
                blood_pressure,
                heart_rate,
                temperature,
                respiratory_rate,
                oxygen_saturation,
                weight,
                height,
                bmi,
                recorded_by
            )
            VALUES (
                $1, $2, $3, $4, $5, $6,
                $7, $8, $9, $10, $11
            )
            RETURNING *
            `,
            [
                patientId,
                consultation_id || null,
                blood_pressure || null,
                heart_rate || null,
                temperature || null,
                respiratory_rate || null,
                oxygen_saturation || null,
                weight || null,
                height || null,
                bmi || null,
                recorded_by || null
            ]
        );

        res.status(201).json(result.rows[0]);

    } catch (error) {
        console.error("Add vital signs error:", error);
        res.status(500).json({
            message: "Failed to save vital signs."
        });
    }
});


// Delete vital signs
/* =====================================================
   GET VITAL SIGNS BY ID
===================================================== */

app.get(
    "/api/vitals/:id",
    authenticateToken,
    requireVitalSignsPatientAccess,
    async (req, res) => {

        try {

            const id =
                Number(req.params.id);

            if (!Number.isInteger(id) || id <= 0) {
                return res.status(400).json({
                    message:
                        "Invalid vital signs ID."
                });
            }

            const result =
                await pool.query(
                    `
                    SELECT
                        id,
                        patient_id,
                        consultation_id,
                        blood_pressure,
                        heart_rate,
                        temperature,
                        respiratory_rate,
                        oxygen_saturation,
                        weight,
                        height,
                        bmi,
                        recorded_by,
                        recorded_at
                    FROM vital_signs
                    WHERE id = $1
                    `,
                    [id]
                );

            if (!result.rows.length) {
                return res.status(404).json({
                    message:
                        "Vital signs record not found."
                });
            }

            res.json(result.rows[0]);

        } catch (error) {

            console.error(
                "Get vital signs by ID error:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to load vital signs."
            });

        }

    }
);


/* =====================================================
   UPDATE VITAL SIGNS
===================================================== */

app.put(
    "/api/vitals/:id",
    authenticateToken,
    requireVitalSignsClinicalAccess,
    async (req, res) => {

        try {

            const id =
                Number(req.params.id);

            if (!Number.isInteger(id) || id <= 0) {
                return res.status(400).json({
                    message:
                        "Invalid vital signs ID."
                });
            }

            const {
                consultation_id,
                blood_pressure,
                heart_rate,
                temperature,
                respiratory_rate,
                oxygen_saturation,
                weight,
                height,
                bmi,
                recorded_by
            } = req.body;

            const result =
                await pool.query(
                    `
                    UPDATE vital_signs
                    SET
                        consultation_id = $1,
                        blood_pressure = $2,
                        heart_rate = $3,
                        temperature = $4,
                        respiratory_rate = $5,
                        oxygen_saturation = $6,
                        weight = $7,
                        height = $8,
                        bmi = $9,
                        recorded_by = $10
                    WHERE id = $11
                    RETURNING *
                    `,
                    [
                        consultation_id || null,
                        blood_pressure || null,
                        heart_rate || null,
                        temperature || null,
                        respiratory_rate || null,
                        oxygen_saturation || null,
                        weight || null,
                        height || null,
                        bmi || null,
                        recorded_by || null,
                        id
                    ]
                );

            if (!result.rows.length) {
                return res.status(404).json({
                    message:
                        "Vital signs record not found."
                });
            }

            res.json(result.rows[0]);

        } catch (error) {

            console.error(
                "Update vital signs error:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to update vital signs."
            });

        }

    }
);

app.delete(
    "/api/vitals/:id",
    authenticateToken,
    requireVitalSignsClinicalAccess,
    async (req, res) => {
    try {
        const id = Number(req.params.id);

        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({
                message: "Invalid vital signs ID."
            });
        }

        const result = await pool.query(
            `
            DELETE FROM vital_signs
            WHERE id = $1
            RETURNING id
            `,
            [id]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({
                message: "Vital signs record not found."
            });
        }

        res.json({
            message: "Vital signs deleted successfully."
        });

    } catch (error) {
        console.error("Delete vital signs error:", error);
        res.status(500).json({
            message: "Failed to delete vital signs."
        });
    }
});



// =====================================================
// CREATE LABORATORY REQUEST
// =====================================================

/* ============================================================
   FRANTETT-LAB-REQUEST-AUTHORIZATION-V1
   Dedicated authorization for laboratory request records.
   ============================================================ */

/* ============================================================
   CENTRAL RECORD AUTHORIZATION LAYER

   Central access model:
     Patient -> own records for read operations
     Patient -> denied for clinical write/delete operations
     Doctor -> only patients linked through appointments
     Active staff -> permitted
   ============================================================ */

/* ============================================================
   RESOURCE-AWARE CENTRAL RECORD AUTHORIZATION LAYER

   Patient:
     - Read own records only
     - Clinical write/delete denied

   Doctor:
     - Access only records belonging to patients linked
       through an existing appointment relationship

   Other staff:
     - Must have an active staff account

   Resource IDs are resolved to patient_id using an explicit
   allowlist. req.params.id is NEVER assumed to be a patient ID.
   ============================================================ */

async function requirePatientProfileWriteAccess(req, res, next) {

    if (!req.user || !req.user.id) {

        return res.status(401).json({
            message: "Authentication required."
        });

    }

    try {

        if (
            String(req.user.account_type || "")
                .trim()
                .toLowerCase() === "patient"
        ) {

            return res.status(403).json({
                message:
                    "You are not authorized to update this patient's profile."
            });

        }

        const userRole =
            String(req.user.role || "")
                .trim()
                .toLowerCase();

        if (userRole === "doctor") {

            if (
                !req.doctorAccount ||
                !req.doctorAccount.doctor_id
            ) {

                let verificationComplete = false;

                await requireDoctorAccount(
                    req,
                    res,
                    () => {
                        verificationComplete = true;
                    }
                );

                if (!verificationComplete) {
                    return;
                }
            }

            const patientId =
                Number(req.params.id);

            if (
                !Number.isInteger(patientId) ||
                patientId <= 0
            ) {

                return res.status(400).json({
                    message:
                        "Invalid patient ID."
                });

            }

            const accessResult =
                await pool.query(
                    `
                    SELECT 1
                    FROM appointments
                    WHERE patient_id = $1
                      AND doctor_id = $2
                    LIMIT 1
                    `,
                    [
                        patientId,
                        req.doctorAccount.doctor_id
                    ]
                );

            if (accessResult.rows.length === 0) {

                return res.status(403).json({
                    message:
                        "You are not authorized to update this patient's profile."
                });

            }

            req.authorizedPatientId =
                patientId;

            return next();

        }

        if (
            ![
                "admin",
                "staff",
                "nurse"
            ].includes(userRole)
        ) {

            return res.status(403).json({
                message:
                    "Staff access required."
            });

        }

        const staffResult =
            await pool.query(
                `
                SELECT
                    id,
                    email,
                    role,
                    full_name,
                    phone,
                    status
                FROM users
                WHERE id = $1
                  AND LOWER(TRIM(role)) IN (
                      'admin',
                      'staff',
                      'nurse'
                  )
                  AND LOWER(TRIM(status)) = 'active'
                LIMIT 1
                `,
                [req.user.id]
            );

        if (staffResult.rows.length === 0) {

            return res.status(403).json({
                message:
                    "Active staff account required."
            });

        }

        req.staffAccount =
            staffResult.rows[0];

        return next();

    } catch (error) {

        console.error(
            "Patient profile write authorization error:",
            error
        );

        return res.status(500).json({
            message:
                "Unable to verify patient profile access."
        });

    }

}

function requireRecordAccess(options = {}) {

    return async function centralRecordAuthorization(req, res, next) {

        try {

            const mode =
                String(options.mode || "read")
                    .trim()
                    .toLowerCase();

            const resource =
                String(options.resource || "")
                    .trim()
                    .toLowerCase();

            const resourceMap = {

                lab_report: {
                    table: "lab_reports",
                    idColumn: "id",
                    idParam: "id"
                },

                lab_result: {
                    table: "lab_results",
                    idColumn: "id",
                    idParam: "id"
                },

                prescription: {
                    table: "prescriptions",
                    idColumn: "id",
                    idParam: "id"
                },

                vital_sign: {
                    table: "vital_signs",
                    idColumn: "id",
                    idParam: "id"
                },

                consultation: {
                    table: "consultations",
                    idColumn: "id",
                    idParam: "id"
                },

                appointment: {
                    table: "appointments",
                    idColumn: "id",
                    idParam: "id"
                }

            };

            const config = resourceMap[resource];

            /*
             * Determine patient ID.
             *
             * Patient-scoped routes already contain patientId.
             * Individual-record routes can provide a resource name,
             * allowing the middleware to safely resolve patient_id.
             */
            let patientId = null;

            if (
                req.params.patientId !== undefined
            ) {

                patientId =
                    Number(req.params.patientId);

                if (
                    !Number.isInteger(patientId) ||
                    patientId <= 0
                ) {
                    return res.status(400).json({
                        message:
                            "Invalid patient ID."
                    });
                }

            } else if (
                req.params.patient_id !== undefined
            ) {

                patientId =
                    Number(req.params.patient_id);

                if (
                    !Number.isInteger(patientId) ||
                    patientId <= 0
                ) {
                    return res.status(400).json({
                        message:
                            "Invalid patient ID."
                    });
                }

            } else if (
                options.patientParam &&
                req.params[options.patientParam] !== undefined
            ) {

                patientId =
                    Number(
                        req.params[options.patientParam]
                    );

                if (
                    !Number.isInteger(patientId) ||
                    patientId <= 0
                ) {
                    return res.status(400).json({
                        message:
                            "Invalid patient ID."
                    });
                }

            } else if (config) {

                const recordId =
                    Number(
                        req.params[config.idParam]
                    );

                if (
                    !Number.isInteger(recordId) ||
                    recordId <= 0
                ) {
                    return res.status(400).json({
                        message:
                            "Invalid record ID."
                    });
                }

                const result =
                    await pool.query(
                        `
                        SELECT patient_id
                        FROM ${config.table}
                        WHERE ${config.idColumn} = $1
                        LIMIT 1
                        `,
                        [recordId]
                    );

                if (result.rows.length === 0) {

                    return res.status(404).json({
                        message:
                            "Record not found."
                    });
                }

                patientId =
                    Number(
                        result.rows[0].patient_id
                    );

                if (
                    !Number.isInteger(patientId) ||
                    patientId <= 0
                ) {
                    return res.status(403).json({
                        message:
                            "Record ownership could not be verified."
                    });
                }

            } else if (
                req.authorizedPatientId !== undefined
            ) {

                patientId =
                    Number(
                        req.authorizedPatientId
                    );

            }

            /*
             * A patient ID is mandatory for patient/doctor
             * ownership authorization.
             */
            if (
                !Number.isInteger(patientId) ||
                patientId <= 0
            ) {
                return res.status(400).json({
                    message:
                        "Patient or record ID is required."
                });
            }

            /*
             * PATIENT ACCOUNT
             */
            if (
                req.user &&
                req.user.account_type === "patient"
            ) {

                if (
                    mode === "write" ||
                    mode === "delete"
                ) {
                    return res.status(403).json({
                        message:
                            "Clinical staff access required."
                    });
                }

                if (
                    Number(req.user.id) !== patientId
                ) {
                    return res.status(403).json({
                        message:
                            "You are not authorized to access this patient's records."
                    });
                }

                req.authorizedPatientId =
                    patientId;

                return next();
            }

            /*
             * DOCTOR ACCOUNT
             */
            const userRole =
                String(req.user?.role || "")
                    .trim()
                    .toLowerCase();

            if (userRole === "doctor") {

                /*
                 * Verify that this authenticated user is an
                 * active Doctor account.
                 */
                if (
                    !req.doctorAccount ||
                    !req.doctorAccount.doctor_id
                ) {

                    let verificationComplete = false;

                    await requireDoctorAccount(
                        req,
                        res,
                        () => {
                            verificationComplete = true;
                        }
                    );

                    if (!verificationComplete) {
                        return;
                    }
                }

                let accessResult;

            if (resource === "appointment") {

                const appointmentId =
                    Number(req.params.id);

                if (
                    !Number.isInteger(appointmentId) ||
                    appointmentId <= 0
                ) {
                    return res.status(400).json({
                        message:
                            "Invalid appointment ID."
                    });
                }

                accessResult =
                    await pool.query(
                        `
                        SELECT 1
                        FROM appointments
                        WHERE id = $1
                          AND patient_id = $2
                          AND doctor_id = $3
                        LIMIT 1
                        `,
                        [
                            appointmentId,
                            patientId,
                            req.doctorAccount.doctor_id
                        ]
                    );

            } else {

                accessResult =
                    await pool.query(
                        `
                        SELECT 1
                        FROM appointments
                        WHERE patient_id = $1
                          AND doctor_id = $2
                        LIMIT 1
                        `,
                        [
                            patientId,
                            req.doctorAccount.doctor_id
                        ]
                    );
            }
if (accessResult.rows.length === 0) {
                    return res.status(403).json({
                        message:
                            "You are not authorized to access this patient's records."
                    });
                }

                req.authorizedPatientId =
                    patientId;

                return next();
            }

            /*
             * OTHER STAFF
             */
            const allowedStaffRoles = [
                "admin",
                "staff",
                "nurse"
            ];

            if (!allowedStaffRoles.includes(userRole)) {
                return res.status(403).json({
                    message:
                        "You are not authorized to access this patient's records."
                });
            }

            let staffVerificationComplete = false;

            await requireStaffAccount(
                req,
                res,
                () => {
                    staffVerificationComplete = true;
                }
            );

            if (!staffVerificationComplete) {
                return;
            }

            req.authorizedPatientId =
                patientId;

            return next();

        } catch (error) {

            console.error(
                "Central record authorization error:",
                error
            );

            if (!res.headersSent) {
                return res.status(500).json({
                    message:
                        "Unable to verify record access."
                });
            }
        }
    };
}

async function requireLabRequestPatientAccess(req, res, next) {

    try {

        let patientId = null;

        if (req.params.patientId !== undefined) {

            patientId = Number(req.params.patientId);

            if (!Number.isInteger(patientId) || patientId <= 0) {
                return res.status(400).json({
                    message: "Invalid patient ID."
                });
            }

        } else if (req.params.id !== undefined) {

            const requestId = Number(req.params.id);

            if (!Number.isInteger(requestId) || requestId <= 0) {
                return res.status(400).json({
                    message: "Invalid laboratory request ID."
                });
            }

            const requestResult = await pool.query(
                `
                SELECT patient_id
                FROM lab_requests
                WHERE id = $1
                LIMIT 1
                `,
                [requestId]
            );

            if (requestResult.rows.length === 0) {
                return res.status(404).json({
                    message: "Laboratory request not found."
                });
            }

            patientId = Number(requestResult.rows[0].patient_id);

        } else {

            return res.status(400).json({
                message: "Patient or laboratory request ID is required."
            });
        }

        if (
            req.user &&
            req.user.account_type === "patient"
        ) {

            if (Number(req.user.id) !== patientId) {
                return res.status(403).json({
                    message:
                        "You are not authorized to access this patient's laboratory records."
                });
            }

            req.authorizedPatientId = patientId;
            return next();
        }

        const userRole =
            String(req.user?.role || "")
                .trim()
                .toLowerCase();

        if (userRole === "doctor") {

            if (
                !req.doctorAccount ||
                !req.doctorAccount.doctor_id
            ) {

                let verificationComplete = false;

                await requireDoctorAccount(
                    req,
                    res,
                    () => {
                        verificationComplete = true;
                    }
                );

                if (!verificationComplete) {
                    return;
                }
            }

            const accessResult = await pool.query(
                `
                SELECT 1
                FROM appointments
                WHERE patient_id = $1
                  AND doctor_id = $2
                LIMIT 1
                `,
                [
                    patientId,
                    req.doctorAccount.doctor_id
                ]
            );

            if (accessResult.rows.length === 0) {
                return res.status(403).json({
                    message:
                        "You are not authorized to access this patient's laboratory records."
                });
            }

            req.authorizedPatientId = patientId;
            return next();
        }

        const allowedStaffRoles = [
            "admin",
            "staff",
            "nurse"
        ];

        if (!allowedStaffRoles.includes(userRole)) {
            return res.status(403).json({
                message:
                    "You are not authorized to access this patient's laboratory records."
            });
        }
        await requireStaffAccount(
            req,
            res,
            () => {}
        );

        if (!req.staffAccount) {
            return;
        }

        req.authorizedPatientId = patientId;
        return next();

    } catch (error) {

        console.error(
            "Lab request patient authorization error:",
            error
        );

        return res.status(500).json({
            message:
                "Unable to verify laboratory request access."
        });
    }
}


async function requireLabRequestClinicalAccess(req, res, next) {

    try {

        if (
            req.user &&
            req.user.account_type === "patient"
        ) {
            return res.status(403).json({
                message:
                    "Clinical staff access required."
            });
        }

        return requireLabRequestPatientAccess(
            req,
            res,
            next
        );

    } catch (error) {

        console.error(
            "Lab request clinical authorization error:",
            error
        );

        return res.status(500).json({
            message:
                "Unable to verify laboratory request access."
        });
    }
}


/* ============================================================
   END FRANTETT-LAB-REQUEST-AUTHORIZATION-V1
   ============================================================ */

app.post(
    "/api/patients/:patientId/lab-requests",
    authenticateToken,
    requireLabRequestClinicalAccess,
    async (req, res) => {

        try {

            const patientId =
                Number(req.params.patientId);

            if (
                !Number.isInteger(patientId) ||
                patientId <= 0
            ) {
                return res.status(400).json({
                    message: "Invalid patient ID."
                });
            }

            const {
    consultation_id,
    requested_tests,
    clinical_information,
    requested_by,
    request_date,
    electronic_signature
} = req.body;

            if (
                !requested_tests ||
                !String(requested_tests).trim()
            ) {
                return res.status(400).json({
                    message:
                        "At least one laboratory investigation is required."
                });
            }

            const consultationId =
                consultation_id
                    ? Number(consultation_id)
                    : null;

            if (
                consultationId !== null &&
                (
                    !Number.isInteger(consultationId) ||
                    consultationId <= 0
                )
            ) {
                return res.status(400).json({
                    message: "Invalid consultation ID."
                });
            }

            if (consultationId !== null) {

                const consultationResult = await pool.query(
                    `
                    SELECT patient_id
                    FROM consultations
                    WHERE id = $1
                    LIMIT 1
                    `,
                    [consultationId]
                );

                if (consultationResult.rows.length === 0) {
                    return res.status(404).json({
                        message: "Consultation not found."
                    });
                }

                if (
                    Number(consultationResult.rows[0].patient_id) !==
                    patientId
                ) {
                    return res.status(400).json({
                        message:
                            "Consultation does not belong to this patient."
                    });
                }
            }

            const result =
                await pool.query(
                    `
                    INSERT INTO lab_requests (
    patient_id,
    consultation_id,
    requested_tests,
    clinical_information,
    requested_by,
    request_date,
    electronic_signature
)
                    VALUES ($1, $2, $3, $4, $5, $6, $7)
                    RETURNING *
                    `,
                    [
    patientId,

    consultationId,

    String(
        requested_tests
    ).trim(),
                        clinical_information
                            ? String(
                                clinical_information
                            ).trim()
                            : null,

                        requested_by
                            ? String(
                                requested_by
                            ).trim()
                            : null,

                        request_date || null,

                        electronic_signature
                            ? String(
                                electronic_signature
                            )
                            : null
                    ]
                );

            res.status(201).json(
                result.rows[0]
            );

        } catch (error) {

            console.error(
                "Create lab request error:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to save laboratory request."
            });
        }
    }
);

// =====================================================
// GET LABORATORY REQUESTS FOR PATIENT
// =====================================================

app.get(
    "/api/patients/:patientId/lab-requests",
    authenticateToken,
    requireLabRequestPatientAccess,
    async (req, res) => {

        try {

            const patientId =
                Number(req.params.patientId);

            if (
                !Number.isInteger(patientId) ||
                patientId <= 0
            ) {

                return res.status(400).json({
                    message: "Invalid patient ID."
                });

            }


            const result =
                await pool.query(
                    `
                    SELECT
    id,
    patient_id,
    consultation_id,
    requested_tests,
    clinical_information,
    requested_by,
    request_date,
    created_at,
    electronic_signature
FROM lab_requests
WHERE patient_id = $1
ORDER BY id DESC
                    `,
                    [patientId]
                );


            res.json(
                result.rows
            );


        } catch (error) {

            console.error(
                "Get laboratory requests error:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to load laboratory requests."
            });

        }

    }
);

// ============================================================


// =====================================================
// DELETE LABORATORY REQUEST
// =====================================================

/* =====================================================
   GET LABORATORY REQUEST BY ID
===================================================== */

app.get(
    "/api/lab-requests/:id",
    authenticateToken,
    requireLabRequestPatientAccess,
    async (req, res) => {

        try {

            const id =
                Number(req.params.id);

            if (!Number.isInteger(id) || id <= 0) {
                return res.status(400).json({
                    message:
                        "Invalid laboratory request ID."
                });
            }

            const result =
                await pool.query(
                    `
                    SELECT
                        id,
                        patient_id,
                        consultation_id,
                        requested_tests,
                        clinical_information,
                        requested_by,
                        request_date,
                        created_at,
                        electronic_signature
                    FROM lab_requests
                    WHERE id = $1
                    `,
                    [id]
                );

            if (!result.rows.length) {
                return res.status(404).json({
                    message:
                        "Laboratory request not found."
                });
            }

            res.json(result.rows[0]);

        } catch (error) {

            console.error(
                "Get laboratory request by ID error:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to load laboratory request."
            });

        }

    }
);


/* =====================================================
   UPDATE LABORATORY REQUEST
===================================================== */

app.put(
    "/api/lab-requests/:id",
    authenticateToken,
    requireLabRequestClinicalAccess,
    async (req, res) => {

        try {

            const id =
                Number(req.params.id);

            if (!Number.isInteger(id) || id <= 0) {
                return res.status(400).json({
                    message:
                        "Invalid laboratory request ID."
                });
            }

            const {
                consultation_id,
                requested_tests,
                clinical_information,
                requested_by,
                request_date,
                electronic_signature
            } = req.body;

            if (
                !requested_tests ||
                !String(requested_tests).trim()
            ) {
                return res.status(400).json({
                    message:
                        "At least one laboratory investigation is required."
                });
            }

            const consultationId =
                consultation_id
                    ? Number(consultation_id)
                    : null;

            if (
                consultationId !== null &&
                (
                    !Number.isInteger(consultationId) ||
                    consultationId <= 0
                )
            ) {
                return res.status(400).json({
                    message: "Invalid consultation ID."
                });
            }

            const requestPatientResult = await pool.query(
                `
                SELECT patient_id
                FROM lab_requests
                WHERE id = $1
                LIMIT 1
                `,
                [id]
            );

            if (requestPatientResult.rows.length === 0) {
                return res.status(404).json({
                    message: "Laboratory request not found."
                });
            }

            const requestPatientId =
                Number(requestPatientResult.rows[0].patient_id);

            if (consultationId !== null) {

                const consultationResult = await pool.query(
                    `
                    SELECT patient_id
                    FROM consultations
                    WHERE id = $1
                    LIMIT 1
                    `,
                    [consultationId]
                );

                if (consultationResult.rows.length === 0) {
                    return res.status(404).json({
                        message: "Consultation not found."
                    });
                }

                if (
                    Number(consultationResult.rows[0].patient_id) !==
                    requestPatientId
                ) {
                    return res.status(400).json({
                        message:
                            "Consultation does not belong to this patient."
                    });
                }
            }

            const result =
                await pool.query(
                    `
                    UPDATE lab_requests
                    SET
                        consultation_id = $1,
                        requested_tests = $2,
                        clinical_information = $3,
                        requested_by = $4,
                        request_date = $5,
                        electronic_signature =
                            COALESCE($6, electronic_signature)
                    WHERE id = $7
                    RETURNING *
                    `,
                    [
                        consultationId,
                        String(
                            requested_tests
                        ).trim(),
                        clinical_information
                            ? String(
                                clinical_information
                            ).trim()
                            : null,
                        requested_by
                            ? String(
                                requested_by
                            ).trim()
                            : null,
                        request_date || null,
                        electronic_signature || null,
                        id
                    ]
                );

            if (!result.rows.length) {
                return res.status(404).json({
                    message:
                        "Laboratory request not found."
                });
            }

            res.json(result.rows[0]);

        } catch (error) {

            console.error(
                "Update laboratory request error:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to update laboratory request."
            });

        }

    }
);

app.delete(
    "/api/lab-requests/:id",
    authenticateToken,
    requireLabRequestClinicalAccess,
    async (req, res) => {

        try {

            const id = Number(req.params.id);

            if (!Number.isInteger(id) || id <= 0) {
                return res.status(400).json({
                    message: "Invalid laboratory request ID."
                });
            }

            const result = await pool.query(
                `
                DELETE FROM lab_requests
                WHERE id = $1
                RETURNING id
                `,
                [id]
            );

            if (result.rowCount === 0) {
                return res.status(404).json({
                    message: "Laboratory request not found."
                });
            }

            res.json({
                message: "Laboratory request deleted successfully.",
                id: result.rows[0].id
            });

        } catch (error) {

            console.error(
                "Delete laboratory request error:",
                error
            );

            res.status(500).json({
                message: "Failed to delete laboratory request."
            });
        }
    }
);


// =====================================================
// EMR - LAB REPORT PANELS
// ============================================================

// Get complete laboratory reports with parameters
app.get("/api/patients/:patientId/lab-reports", authenticateToken, requireDoctorPatientAccess, async (req, res) => {
    try {

        const patientId = Number(req.params.patientId);

        if (!Number.isInteger(patientId) || patientId <= 0) {
            return res.status(400).json({
                message: "Invalid patient ID."
            });
        }

        const reportsResult = await pool.query(
            `
            SELECT
                id,
                patient_id,
                consultation_id,
                test_name,
                result_date,
                status,
                recorded_by,
                notes,
                created_at
            FROM lab_reports
            WHERE patient_id = $1
            ORDER BY result_date DESC NULLS LAST, created_at DESC
            `,
            [patientId]
        );

        const reports = reportsResult.rows;

        for (const report of reports) {

            const parametersResult = await pool.query(
                `
                SELECT
                    id,
                    parameter_name,
                    result_value,
                    unit,
                    flag,
                    reference_range
                FROM lab_report_parameters
                WHERE lab_report_id = $1
                ORDER BY id ASC
                `,
                [report.id]
            );

            report.parameters = parametersResult.rows;
        }

        res.json(reports);

    } catch (error) {

        console.error(
            "Get lab reports error:",
            error
        );

        res.status(500).json({
            message: "Failed to load laboratory reports."
        });
    }
});


// Create a complete laboratory report
app.post("/api/patients/:patientId/lab-reports", authenticateToken, requireDoctorPatientAccess, async (req, res) => {

    const client = await pool.connect();

    try {

        const patientId = Number(req.params.patientId);

        if (!Number.isInteger(patientId) || patientId <= 0) {
            return res.status(400).json({
                message: "Invalid patient ID."
            });
        }

        const {
            consultation_id,
            test_name,
            result_date,
            status,
            recorded_by,
            notes,
            parameters
        } = req.body;

        if (!test_name || !String(test_name).trim()) {
            return res.status(400).json({
                message: "Test name is required."
            });
        }

        if (!Array.isArray(parameters)) {
            return res.status(400).json({
                message: "Parameters must be an array."
            });
        }

        await client.query("BEGIN");

        const reportResult = await client.query(
            `
            INSERT INTO lab_reports (
                patient_id,
                consultation_id,
                test_name,
                result_date,
                status,
                recorded_by,
                notes
            )
            VALUES (
                $1, $2, $3, $4, $5, $6, $7
            )
            RETURNING *
            `,
            [
                patientId,
                consultation_id || null,
                String(test_name).trim(),
                result_date || null,
                status || "Final",
                recorded_by || null,
                notes || null
            ]
        );

        const report = reportResult.rows[0];

        for (const parameter of parameters) {

            if (
                !parameter.parameter_name ||
                !String(parameter.parameter_name).trim()
            ) {
                continue;
            }

            await client.query(
                `
                INSERT INTO lab_report_parameters (
                    lab_report_id,
                    parameter_name,
                    result_value,
                    unit,
                    flag,
                    reference_range
                )
                VALUES (
                    $1, $2, $3, $4, $5, $6
                )
                `,
                [
                    report.id,
                    String(parameter.parameter_name).trim(),
                    parameter.result_value || null,
                    parameter.unit || null,
                    parameter.flag || null,
                    parameter.reference_range || null
                ]
            );
        }

        await client.query("COMMIT");

        const finalParameters = await pool.query(
            `
            SELECT
                id,
                parameter_name,
                result_value,
                unit,
                flag,
                reference_range
            FROM lab_report_parameters
            WHERE lab_report_id = $1
            ORDER BY id ASC
            `,
            [report.id]
        );

        report.parameters = finalParameters.rows;

        res.status(201).json(report);

    } catch (error) {

        await client.query("ROLLBACK");

        console.error(
            "Create lab report error:",
            error
        );

        res.status(500).json({
            message: "Failed to save laboratory report."
        });

    } finally {

        client.release();

    }
});


// Delete complete laboratory report
/* =====================================================
   GET LABORATORY REPORT BY ID
===================================================== */

app.get(
    "/api/lab-reports/:id",
    authenticateToken,
    requireRecordAccess({
        resource: "lab_report",
        mode: "read"
    }),
    async (req, res) => {

        try {

            const id =
                Number(req.params.id);

            if (!Number.isInteger(id) || id <= 0) {
                return res.status(400).json({
                    message:
                        "Invalid laboratory report ID."
                });
            }

            const reportResult =
                await pool.query(
                    `
                    SELECT
                        id,
                        patient_id,
                        consultation_id,
                        test_name,
                        result_date,
                        status,
                        recorded_by,
                        notes,
                        created_at
                    FROM lab_reports
                    WHERE id = $1
                    `,
                    [id]
                );

            if (!reportResult.rows.length) {
                return res.status(404).json({
                    message:
                        "Laboratory report not found."
                });
            }

            const report =
                reportResult.rows[0];

            const parametersResult =
                await pool.query(
                    `
                    SELECT
                        id,
                        parameter_name,
                        result_value,
                        unit,
                        flag,
                        reference_range
                    FROM lab_report_parameters
                    WHERE lab_report_id = $1
                    ORDER BY id ASC
                    `,
                    [id]
                );

            report.parameters =
                parametersResult.rows;

            res.json(report);

        } catch (error) {

            console.error(
                "Get laboratory report by ID error:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to load laboratory report."
            });

        }

    }
);


/* =====================================================
   UPDATE LABORATORY REPORT
===================================================== */

app.put(
    "/api/lab-reports/:id",
    authenticateToken,
    requireRecordAccess({
        resource: "lab_report",
        mode: "write"
    }),
    async (req, res) => {

        const client =
            await pool.connect();

        try {

            const id =
                Number(req.params.id);

            if (!Number.isInteger(id) || id <= 0) {
                return res.status(400).json({
                    message:
                        "Invalid laboratory report ID."
                });
            }

            const {
                consultation_id,
                test_name,
                result_date,
                status,
                recorded_by,
                notes,
                parameters
            } = req.body;

            if (
                !test_name ||
                !String(test_name).trim()
            ) {
                return res.status(400).json({
                    message:
                        "Test name is required."
                });
            }

            if (!Array.isArray(parameters)) {
                return res.status(400).json({
                    message:
                        "Parameters must be an array."
                });
            }

            await client.query("BEGIN");

            const reportResult =
                await client.query(
                    `
                    UPDATE lab_reports
                    SET
                        consultation_id = $1,
                        test_name = $2,
                        result_date = $3,
                        status = $4,
                        recorded_by = $5,
                        notes = $6
                    WHERE id = $7
                    RETURNING *
                    `,
                    [
                        consultation_id || null,
                        String(
                            test_name
                        ).trim(),
                        result_date || null,
                        status || "Final",
                        recorded_by || null,
                        notes || null,
                        id
                    ]
                );

            if (!reportResult.rows.length) {

                await client.query("ROLLBACK");

                return res.status(404).json({
                    message:
                        "Laboratory report not found."
                });

            }

            await client.query(
                `
                DELETE FROM lab_report_parameters
                WHERE lab_report_id = $1
                `,
                [id]
            );

            for (const parameter of parameters) {

                if (
                    !parameter.parameter_name ||
                    !String(
                        parameter.parameter_name
                    ).trim()
                ) {
                    continue;
                }

                await client.query(
                    `
                    INSERT INTO lab_report_parameters (
                        lab_report_id,
                        parameter_name,
                        result_value,
                        unit,
                        flag,
                        reference_range
                    )
                    VALUES (
                        $1, $2, $3, $4, $5, $6
                    )
                    `,
                    [
                        id,
                        String(
                            parameter.parameter_name
                        ).trim(),
                        parameter.result_value || null,
                        parameter.unit || null,
                        parameter.flag || null,
                        parameter.reference_range || null
                    ]
                );

            }

            await client.query("COMMIT");

            const finalParameters =
                await pool.query(
                    `
                    SELECT
                        id,
                        parameter_name,
                        result_value,
                        unit,
                        flag,
                        reference_range
                    FROM lab_report_parameters
                    WHERE lab_report_id = $1
                    ORDER BY id ASC
                    `,
                    [id]
                );

            const report =
                reportResult.rows[0];

            report.parameters =
                finalParameters.rows;

            res.json(report);

        } catch (error) {

            try {
                await client.query("ROLLBACK");
            } catch (_) {
                // Transaction may already have been rolled back.
            }

            console.error(
                "Update laboratory report error:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to update laboratory report."
            });

        } finally {

            client.release();

        }

    }
);

app.delete(
    "/api/lab-reports/:id",
    authenticateToken,
    requireRecordAccess({
        resource: "lab_report",
        mode: "delete"
    }),
    async (req, res) => {

        try {

            const id = Number(req.params.id);

            if (!Number.isInteger(id) || id <= 0) {
                return res.status(400).json({
                    message: "Invalid laboratory report ID."
                });
            }

            const reportResult = await pool.query(
                `
                SELECT patient_id
                FROM lab_reports
                WHERE id = $1
                `,
                [id]
            );

            if (reportResult.rows.length === 0) {
                return res.status(404).json({
                    message: "Laboratory report not found."
                });
            }

            const patientId =
                Number(reportResult.rows[0].patient_id);

            const userRole =
                String(req.user?.role || "")
                    .trim()
                    .toLowerCase();

            if (userRole === "doctor") {

                if (
                    !req.doctorAccount ||
                    !req.doctorAccount.doctor_id
                ) {

                    let verificationComplete = false;

                    await requireDoctorAccount(
                        req,
                        res,
                        () => {
                            verificationComplete = true;
                        }
                    );

                    if (!verificationComplete) {
                        return;
                    }
                }

                const accessResult =
                    await pool.query(
                        `
                        SELECT 1
                        FROM appointments
                        WHERE patient_id = $1
                          AND doctor_id = $2
                        LIMIT 1
                        `,
                        [
                            patientId,
                            req.doctorAccount.doctor_id
                        ]
                    );

                if (accessResult.rows.length === 0) {
                    return res.status(403).json({
                        message:
                            "You are not authorized to access this patient's records."
                    });
                }
            }

            const result = await pool.query(
                `
                DELETE FROM lab_reports
                WHERE id = $1
                RETURNING id
                `,
                [id]
            );

            if (result.rowCount === 0) {
                return res.status(404).json({
                    message: "Laboratory report not found."
                });
            }

            res.json({
                message:
                    "Laboratory report deleted successfully."
            });

        } catch (error) {

            console.error(
                "Delete lab report error:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to delete laboratory report."
            });
        }
    }
);

// EMR - LAB RESULTS
// ============================================================

// Get laboratory results for a patient
app.get("/api/patients/:patientId/labs", authenticateToken, requireDoctorPatientAccess, async (req, res) => {
    try {
        const patientId = Number(req.params.patientId);

        if (!Number.isInteger(patientId) || patientId <= 0) {
            return res.status(400).json({
                message: "Invalid patient ID."
            });
        }

        const result = await pool.query(
            `
            SELECT
                id,
                patient_id,
                consultation_id,
                test_name,
                result_value,
                unit,
                reference_range,
                result_date,
                status,
                notes,
                recorded_by,
                created_at
            FROM lab_results
            WHERE patient_id = $1
            ORDER BY result_date DESC NULLS LAST, created_at DESC
            `,
            [patientId]
        );

        res.json(result.rows);

    } catch (error) {
        console.error("Get lab results error:", error);
        res.status(500).json({
            message: "Failed to load laboratory results."
        });
    }
});


// Add laboratory result
app.post("/api/patients/:patientId/labs", authenticateToken, requireDoctorPatientAccess, async (req, res) => {
    try {
        const patientId = Number(req.params.patientId);

        if (!Number.isInteger(patientId) || patientId <= 0) {
            return res.status(400).json({
                message: "Invalid patient ID."
            });
        }

        const {
            consultation_id,
            test_name,
            result_value,
            unit,
            reference_range,
            result_date,
            status,
            notes,
            recorded_by
        } = req.body;

        if (!test_name || !String(test_name).trim()) {
            return res.status(400).json({
                message: "Test name is required."
            });
        }

        let consultationId = null;

        if (
            consultation_id !== undefined &&
            consultation_id !== null &&
            consultation_id !== ""
        ) {
            consultationId = Number(consultation_id);

            if (
                !Number.isInteger(consultationId) ||
                consultationId <= 0
            ) {
                return res.status(400).json({
                    message: "Invalid consultation ID."
                });
            }

            const consultationResult = await pool.query(
                `
                SELECT patient_id
                FROM consultations
                WHERE id = $1
                LIMIT 1
                `,
                [consultationId]
            );

            if (consultationResult.rows.length === 0) {
                return res.status(404).json({
                    message: "Consultation not found."
                });
            }

            const consultationPatientId =
                Number(consultationResult.rows[0].patient_id);

            if (
                !Number.isInteger(consultationPatientId) ||
                consultationPatientId <= 0
            ) {
                return res.status(403).json({
                    message:
                        "Consultation ownership could not be verified."
                });
            }

            if (consultationPatientId !== patientId) {
                return res.status(400).json({
                    message:
                        "Consultation does not belong to this patient."
                });
            }
        }

        const result = await pool.query(
            `
            INSERT INTO lab_results (
                patient_id,
                consultation_id,
                test_name,
                result_value,
                unit,
                reference_range,
                result_date,
                status,
                notes,
                recorded_by
            )
            VALUES (
                $1, $2, $3, $4, $5,
                $6, $7, $8, $9, $10
            )
            RETURNING *
            `,
            [
                patientId,
                consultationId,
                String(test_name).trim(),
                result_value || null,
                unit || null,
                reference_range || null,
                result_date || null,
                status || "Final",
                notes || null,
                recorded_by || null
            ]
        );

        res.status(201).json(result.rows[0]);

    } catch (error) {
        console.error("Add lab result error:", error);
        res.status(500).json({
            message: "Failed to save laboratory result."
        });
    }
});


// Update laboratory result
app.put("/api/labs/:id", authenticateToken,
        requireRecordAccess({
            resource: "lab_result",
            mode: "write"
        }), async (req, res) => {
    try {
        const id = Number(req.params.id);

        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({
                message: "Invalid laboratory result ID."
            });
        }

        const patientResult = await pool.query(
            `
            SELECT patient_id
            FROM lab_results
            WHERE id = $1
            `,
            [id]
        );

        if (patientResult.rows.length === 0) {
            return res.status(404).json({
                message: "Laboratory result not found."
            });
        }

        const patientId =
            Number(patientResult.rows[0].patient_id);

        const userRole =
            String(req.user?.role || "")
                .trim()
                .toLowerCase();

        if (userRole === "doctor") {

            if (
                !req.doctorAccount ||
                !req.doctorAccount.doctor_id
            ) {

                let verificationComplete = false;

                await requireDoctorAccount(
                    req,
                    res,
                    () => {
                        verificationComplete = true;
                    }
                );

                if (!verificationComplete) {
                    return;
                }
            }

            const accessResult =
                await pool.query(
                    `
                    SELECT 1
                    FROM appointments
                    WHERE patient_id = $1
                      AND doctor_id = $2
                    LIMIT 1
                    `,
                    [
                        patientId,
                        req.doctorAccount.doctor_id
                    ]
                );

            if (accessResult.rows.length === 0) {
                return res.status(403).json({
                    message:
                        "You are not authorized to access this patient's records."
                });
            }
        }
        const {
            test_name,
            result_value,
            unit,
            reference_range,
            result_date,
            status,
            notes,
            recorded_by
        } = req.body;

        if (!test_name || !String(test_name).trim()) {
            return res.status(400).json({
                message: "Test name is required."
            });
        }

        const result = await pool.query(
            `
            UPDATE lab_results
            SET
                test_name = $1,
                result_value = $2,
                unit = $3,
                reference_range = $4,
                result_date = $5,
                status = $6,
                notes = $7,
                recorded_by = $8
            WHERE id = $9
            RETURNING *
            `,
            [
                String(test_name).trim(),
                result_value || null,
                unit || null,
                reference_range || null,
                result_date || null,
                status || "Final",
                notes || null,
                recorded_by || null,
                id
            ]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({
                message: "Laboratory result not found."
            });
        }

        res.json(result.rows[0]);

    } catch (error) {
        console.error("Update lab result error:", error);
        res.status(500).json({
            message: "Failed to update laboratory result."
        });
    }
});


// Delete laboratory result
app.delete("/api/labs/:id", authenticateToken,
        requireRecordAccess({
            resource: "lab_result",
            mode: "delete"
        }), async (req, res) => {
    try {
        const id = Number(req.params.id);

        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({
                message: "Invalid laboratory result ID."
            });
        }

        const patientResult = await pool.query(
            `
            SELECT patient_id
            FROM lab_results
            WHERE id = $1
            `,
            [id]
        );

        if (patientResult.rows.length === 0) {
            return res.status(404).json({
                message: "Laboratory result not found."
            });
        }

        const patientId =
            Number(patientResult.rows[0].patient_id);

        const userRole =
            String(req.user?.role || "")
                .trim()
                .toLowerCase();

        if (userRole === "doctor") {

            if (
                !req.doctorAccount ||
                !req.doctorAccount.doctor_id
            ) {

                let verificationComplete = false;

                await requireDoctorAccount(
                    req,
                    res,
                    () => {
                        verificationComplete = true;
                    }
                );

                if (!verificationComplete) {
                    return;
                }
            }

            const accessResult =
                await pool.query(
                    `
                    SELECT 1
                    FROM appointments
                    WHERE patient_id = $1
                      AND doctor_id = $2
                    LIMIT 1
                    `,
                    [
                        patientId,
                        req.doctorAccount.doctor_id
                    ]
                );

            if (accessResult.rows.length === 0) {
                return res.status(403).json({
                    message:
                        "You are not authorized to access this patient's records."
                });
            }
        }
        const result = await pool.query(
            `
            DELETE FROM lab_results
            WHERE id = $1
            RETURNING id
            `,
            [id]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({
                message: "Laboratory result not found."
            });
        }

        res.json({
            message: "Laboratory result deleted successfully."
        });

    } catch (error) {
        console.error("Delete lab result error:", error);
        res.status(500).json({
            message: "Failed to delete laboratory result."
        });
    }
});

// ==========================================
// LIVEKIT VIDEO TOKEN
// ==========================================

app.post(
    "/api/video/token",
    authenticateToken,
    async (req, res) => {

        try {

            const {
                appointment_id,
                participant_name
            } = req.body;

            if (!appointment_id) {
                return res.status(400).json({
                    message: "Appointment ID is required."
                });
            }

            // Find appointment
            const result = await pool.query(
                `
                SELECT
                    id,
                    patient_id,
                    doctor_id,
                    meeting_room,
                    meeting_provider,
                    status
                FROM appointments
                WHERE id = $1
                LIMIT 1
                `,
                [appointment_id]
            );

            if (result.rows.length === 0) {
                return res.status(404).json({
                    message: "Appointment not found."
                });
            }

            const appointment = result.rows[0];
            // Only confirmed appointments may start a video consultation.
            if (appointment.status !== "Confirmed") {
                return res.status(400).json({
                    message:
                        "Video consultation is only available for confirmed appointments."
                });
            }
            // ------------------------------------------
            // VERIFY APPOINTMENT PARTICIPANT ACCESS
            // ------------------------------------------

            const userRole =
                String(req.user?.role || "")
                    .trim()
                    .toLowerCase();

            const accountType =
                String(req.user?.account_type || "")
                    .trim()
                    .toLowerCase();

            if (accountType === "patient") {

                const authenticatedPatientId =
                    Number(req.user.id);

                const appointmentPatientId =
                    Number(appointment.patient_id);

                if (
                    !Number.isInteger(authenticatedPatientId) ||
                    authenticatedPatientId !== appointmentPatientId
                ) {
                    return res.status(403).json({
                        message:
                            "You are not authorized to join this appointment."
                    });
                }

            } else if (userRole === "doctor") {

                if (
                    !req.doctorAccount ||
                    !req.doctorAccount.doctor_id
                ) {

                    let verificationComplete = false;

                    await requireDoctorAccount(
                        req,
                        res,
                        () => {
                            verificationComplete = true;
                        }
                    );

                    if (!verificationComplete) {
                        return;
                    }
                }

                const authenticatedDoctorId =
                    Number(req.doctorAccount.doctor_id);

                const appointmentDoctorId =
                    Number(appointment.doctor_id);

                if (
                    !Number.isInteger(authenticatedDoctorId) ||
                    authenticatedDoctorId !== appointmentDoctorId
                ) {
                    return res.status(403).json({
                        message:
                            "You are not authorized to join this appointment."
                    });
                }

            } else {

                return res.status(403).json({
                    message:
                        "You are not authorized to join this appointment."
                });
            }

            const videoPaymentCheck = await pool.query(
                `
                SELECT EXISTS (
                    SELECT 1
                    FROM payments
                    WHERE appointment_id = $1
                      AND status = 'Paid'
                ) AS has_paid_payment
                `,
                [appointment_id]
            );

            if (!videoPaymentCheck.rows[0]?.has_paid_payment) {
                return res.status(402).json({
                    message:
                        "Please complete payment before starting your video consultation."
                });
            }

            if (!appointment.meeting_room) {
                return res.status(400).json({
                    message: "No video meeting room exists for this appointment."
                });
            }

            if (appointment.meeting_provider !== "livekit") {
                return res.status(400).json({
                    message: "This appointment is not configured for LiveKit."
                });
            }

            // ------------------------------------------
            // LIVEKIT SERVER CONFIGURATION
            // ------------------------------------------

            const LIVEKIT_API_KEY =
                process.env.LIVEKIT_API_KEY;

            const LIVEKIT_API_SECRET =
                process.env.LIVEKIT_API_SECRET;

            const LIVEKIT_URL =
                process.env.LIVEKIT_URL;

            if (
                !LIVEKIT_API_KEY ||
                !LIVEKIT_API_SECRET ||
                !LIVEKIT_URL
            ) {

                console.error(
                    "LiveKit environment variables are missing."
                );

                return res.status(500).json({
                    message:
                        "Video service is not configured."
                });
            }

            // ------------------------------------------
            // CREATE PARTICIPANT TOKEN
            // ------------------------------------------

            const participantIdentity =
                `${req.user.id}-${Date.now()}`;

            const participantName =
                participant_name ||
                req.user.email ||
                "Participant";

            const token =
                new AccessToken(
                    LIVEKIT_API_KEY,
                    LIVEKIT_API_SECRET,
                    {
                        identity: participantIdentity,
                        name: participantName,
                        ttl: "2h"
                    }
                );

            token.addGrant({
                roomJoin: true,
                room: appointment.meeting_room,
                canPublish: true,
                canSubscribe: true
            });

            const jwtToken =
                await token.toJwt();

            res.json({
                token: jwtToken,
                serverUrl: LIVEKIT_URL,
                roomName: appointment.meeting_room
            });

        } catch (error) {

            console.error(
                "LiveKit token error:",
                error
            );

            res.status(500).json({
                message:
                    "Failed to create video access token."
            });

        }
    }
);

// ==========================================
// START SERVER
// ==========================================

/* ==========================================
   PAYMENT API
   ========================================== */

app.post(
    "/api/payments",
    (req, res) => {
        return res.status(410).json({
            error: "Generic payment creation is disabled. Use the appropriate payment provider workflow."
        });
    }
);

/* GET ALL PAYMENTS ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¾ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¾Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€šÃ‚Â¦ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ÃƒÂ¢Ã¢â‚¬Å¾Ã‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã¢â‚¬Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ÃƒÆ’Ã†â€™Ãƒâ€šÃ‚Â¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡Ãƒâ€šÃ‚Â¬ÃƒÆ’Ã¢â‚¬Â¦Ãƒâ€šÃ‚Â¡ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬Ãƒâ€¦Ã‚Â¡ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â ADMIN STAFF WORKSPACE */
app.get(
    "/api/payments",
    authenticateToken,
    requireAdmin,
    async (req, res) => {
        try {
            const result = await pool.query(`
                SELECT
                    pay.id,
                    pay.patient_id,
                    pay.appointment_id,
                    pay.consultation_id,
                    pay.amount,
                    pay.currency,
                    pay.payment_method,
                    pay.payment_provider,
                    pay.status,
                    pay.transaction_id,
                    pay.provider_payment_id,
                    pay.description,
                    pay.paid_at,
                    pay.created_at,
                    pay.updated_at,
                    p.first_name AS patient_first_name,
                    p.last_name AS patient_last_name,
                    a.status AS appointment_status,
                    CASE
                        WHEN LOWER(COALESCE(pay.status, '')) = 'paid'
                         AND LOWER(COALESCE(a.status, '')) = 'cancelled'
                        THEN TRUE
                        ELSE FALSE
                    END AS review_required
                FROM payments pay
                LEFT JOIN patients p
                    ON pay.patient_id = p.id
                LEFT JOIN appointments a
                    ON pay.appointment_id = a.id
                ORDER BY pay.created_at DESC
            `);

            res.json(result.rows);
        } catch (error) {
            console.error("Error loading all payments:", error);

            res.status(500).json({
                message: "Failed to load payment records."
            });
        }
    }
);
/* GET PAYMENTS FOR PATIENT */
app.get(
    "/api/payments/patient/:patientId",
    authenticateToken,
    requirePaymentPatientAccess,
    async (req, res) => {
        try {
            const result = await pool.query(
                `
                SELECT *
                FROM payments
                WHERE patient_id = $1
                ORDER BY created_at DESC
                `,
                [req.params.patientId]
            );

            res.json(result.rows);

        } catch (error) {
            console.error("Get patient payments error:", error);
            res.status(500).json({
                error: "Failed to retrieve patient payments."
            });
        }
    }
);


/* GET PAYMENTS FOR APPOINTMENT */
app.get(
    "/api/payments/appointment/:appointmentId",
    authenticateToken,
    requirePaymentPatientAccess,
    async (req, res) => {
        try {
            const result = await pool.query(
                `
                SELECT *
                FROM payments
                WHERE appointment_id = $1
                ORDER BY created_at DESC
                `,
                [req.params.appointmentId]
            );

            res.json(result.rows);

        } catch (error) {
            console.error("Get appointment payments error:", error);
            res.status(500).json({
                error: "Failed to retrieve appointment payments."
            });
        }
    }
);


/* GET PAYMENTS FOR CONSULTATION */
app.get(
    "/api/payments/consultation/:consultationId",
    authenticateToken,
    requirePaymentPatientAccess,
    async (req, res) => {
        try {
            const result = await pool.query(
                `
                SELECT *
                FROM payments
                WHERE consultation_id = $1
                ORDER BY created_at DESC
                `,
                [req.params.consultationId]
            );

            res.json(result.rows);

        } catch (error) {
            console.error("Get consultation payments error:", error);
            res.status(500).json({
                error: "Failed to retrieve consultation payments."
            });
        }
    }
);

/* ==========================================
   MTN MOMO - CREATE REQUEST TO PAY
   ========================================== */

app.post(
    "/api/payments/mtn/create-request",
    authenticateToken,
    requirePaymentPatientAccess,
    async (req, res) => {
        try {
            const {
                patient_id,
                appointment_id,
                consultation_id,
                amount,
                currency = "GHS",
                payer_msisdn,
                description
            } = req.body;
            const submittedAmount =
                typeof amount === "number"
                    ? amount
                    : typeof amount === "string" && amount.trim() !== ""
                        ? Number(amount)
                        : NaN;

            if (
                !Number.isFinite(submittedAmount) ||
                submittedAmount <= 0 ||
                !Number.isSafeInteger(Math.round(submittedAmount * 100)) ||
                Math.abs(
                    submittedAmount -
                    Math.round(submittedAmount * 100) / 100
                ) > 1e-8
            ) {
                return res.status(400).json({
                    error: "Enter a valid positive payment amount with no more than two decimal places."
                });
            }

            const numericAmount =
                Math.round(submittedAmount * 100) / 100;

            if (!patient_id || !payer_msisdn) { return res.status(400).json({ error: "patient_id and payer_msisdn are required." }); }

            const paymentReferencesValid =
                await requirePaymentReferenceIntegrity(
                    req,
                    res,
                    patient_id,
                    appointment_id,
                    consultation_id
                );

            if (!paymentReferencesValid) {
                return;
            }

            const patientCountryResult = await pool.query(
                "SELECT country_of_residence FROM patients WHERE id = $1",
                [patient_id]
            );

            if (patientCountryResult.rows.length === 0) {
                return res.status(404).json({ error: "Patient not found." });
            }

            const savedCountry = String(
                patientCountryResult.rows[0].country_of_residence || ""
            ).trim();

            if (!savedCountry) {
                return res.status(400).json({
                    error: "Country of residence is missing. Please update your patient profile before payment."
                });
            }

            const canonicalCountry =
                normalizeCountryOfResidence(savedCountry);

            if (!canonicalCountry) {
                return res.status(400).json({
                    error: "The saved country of residence is not recognized. Please correct your patient profile before payment."
                });
            }

            if (canonicalCountry !== "Ghana") {
                return res.status(400).json({
                    error: "MTN MoMo payments are available only to patients residing in Ghana. Use Stripe in CAD instead."
                });
            }

            const paymentCurrency = "GHS";

            /*
             * Create our internal payment record first.
             * It remains Pending until MTN confirms SUCCESSFUL.
             */
            const paymentCreation = await createPaymentWithoutDuplicate([
                patient_id,
                appointment_id || null,
                consultation_id || null,
                numericAmount,
                paymentCurrency,
                "mobile_money",
                "mtn_momo",
                "Pending",
                description || "FranTett Healthcare MTN MoMo payment"
            ]);

            if (paymentCreation.duplicate) {
                return res.status(409).json({
                    error: "A Pending or Paid payment already exists for this appointment or consultation.",
                    existing_payment_id: paymentCreation.existingPayment.id,
                    existing_payment_status: paymentCreation.existingPayment.status
                });
            }

            const payment = paymentCreation.payment;

            /*
             * MTN requires a UUID v4 X-Reference-Id.
             */
            const referenceId = crypto.randomUUID();

            /*
             * Unique identifier for our payment request.
             */
            const externalId =
                `FRANTETT-${payment.id}-${Date.now()}`;

            let mtnRequestAttempted = false;

            try {

                const accessToken = await getMtnAccessToken();

                /*
                 * Save the MTN reference before sending the request.
                 * This allows the status endpoint to reconcile an
                 * uncertain provider response.
                 */
                const referenceSaved = await pool.query(
                    `
                    UPDATE payments
                    SET
                        provider_payment_id = $1,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = $2
                      AND payment_provider = 'mtn_momo'
                      AND status <> 'Paid'
                    RETURNING *
                    `,
                    [referenceId, payment.id]
                );

                if (referenceSaved.rowCount !== 1) {
                    throw new Error(
                        "Unable to save the MTN payment reference."
                    );
                }

                mtnRequestAttempted = true;

                const mtnResponse = await fetch(
                    `${MTN_BASE_URL}/collection/v1_0/requesttopay`,
                    {
                        signal: AbortSignal.timeout(MTN_REQUEST_TIMEOUT_MS),
                        method: "POST",

                        headers: {
                            "Authorization":
                                `Bearer ${accessToken}`,

                            "X-Reference-Id":
                                referenceId,
                            "X-Callback-Url": `https://frantett-healthcare.onrender.com/api/payments/mtn/callback/${encodeURIComponent(referenceId)}/${createMtnCallbackHash(referenceId)}`,

                            "X-Target-Environment":
                                MTN_TARGET_ENVIRONMENT,

                            "Ocp-Apim-Subscription-Key":
                                MTN_SUBSCRIPTION_KEY,

                            "Content-Type":
                                "application/json"
                        },

                        body: JSON.stringify({
                            amount: numericAmount.toFixed(2),

                            currency: MTN_REQUEST_CURRENCY,

                            externalId: externalId,

                            payer: {
                                partyIdType: "MSISDN",
                                partyId: String(payer_msisdn)
                            },

                            payerMessage:
                                "FranTett Healthcare payment",

                            payeeNote:
                                description ||
                                "FranTett Healthcare"
                        })
                    }
                );

                if (!mtnResponse.ok) {

                    await logMtnProviderError("MTN RequestToPay failed.", mtnResponse);

                    return res.status(502).json({
                        error:
                            "MTN MoMo payment outcome could not be confirmed. Check payment status before retrying.",
                        payment_id:
                            payment.id,
                        reference_id:
                            referenceId,
                        mtn_status:
                            mtnResponse.status,
                        outcome_uncertain:
                            true,
                        status:
                            "Pending"
                    });
                }

                /*
                 * MTN accepted the request.
                 * 202 means the transaction is now being processed.
                 */
                res.status(202).json({
                    message:
                        "MTN MoMo payment request accepted.",
                    payment:
                        referenceSaved.rows[0],
                    reference_id:
                        referenceId,
                    external_id:
                        externalId,
                    status:
                        "Pending"
                });

            } catch (mtnError) {

                console.error(
                    mtnRequestAttempted
                        ? "MTN MoMo outcome uncertain; payment remains pending:"
                        : "MTN MoMo request preparation failed:",
                    mtnError
                );

                if (mtnRequestAttempted) {
                    return res.status(502).json({
                        error:
                            "MTN MoMo payment outcome could not be confirmed. Check payment status before retrying.",
                        payment_id:
                            payment.id,
                        reference_id:
                            referenceId,
                        outcome_uncertain:
                            true,
                        status:
                            "Pending"
                    });
                }

                try {
                    await pool.query(
                        `
                        UPDATE payments
                        SET status = 'Failed',
                            updated_at = CURRENT_TIMESTAMP
                        WHERE id = $1
                          AND status = 'Pending'
                        `
                        ,
                        [payment.id]
                    );

                    return res.status(500).json({
                        error:
                            "Unable to prepare the MTN MoMo request. No provider request was sent. You may try again.",
                        payment_id:
                            payment.id,
                        status:
                            "Failed"
                    });

                } catch (updateError) {
                    console.error(
                        "Unable to mark the unsent MTN payment as Failed:",
                        updateError
                    );

                    return res.status(500).json({
                        error:
                            "The MTN request was not sent, but the payment record could not be updated. Check its status before retrying.",
                        payment_id:
                            payment.id,
                        status:
                            "Pending",
                        outcome_uncertain:
                            false
                    });
                }

            }

        } catch (error) {

            console.error(
                "Create MTN MoMo payment error:",
                error
            );

            res.status(500).json({
                error:
                    "Failed to create MTN MoMo payment."
            });
        }
    }
);


/* ==========================================
   MTN MOMO - RESUME EXISTING APPOINTMENT PAYMENT
   ========================================== */

app.post(
    "/api/payments/mtn/resume/:id",
    authenticateToken,
    requirePaymentPatientAccess,
    async (req, res) => {
        let referenceId = null;
        let payment = null;
        let mtnRequestAttempted = false;

        try {
            const paymentId = Number.parseInt(req.params.id, 10);
            const patientId = Number(req.authorizedPatientId);

            if (
                !Number.isSafeInteger(paymentId) ||
                paymentId <= 0 ||
                !Number.isSafeInteger(patientId) ||
                patientId <= 0
            ) {
                return res.status(400).json({
                    error: "Invalid payment or patient reference."
                });
            }

            const paymentResult = await pool.query(
                `
                SELECT
                    p.id,
                    p.patient_id,
                    p.appointment_id,
                    p.amount,
                    p.currency,
                    p.status,
                    p.payment_provider,
                    p.provider_payment_id,
                    a.status AS appointment_status
                FROM payments p
                INNER JOIN appointments a
                    ON a.id = p.appointment_id
                   AND a.patient_id = p.patient_id
                WHERE p.id = $1
                  AND p.patient_id = $2
                LIMIT 1
                `,
                [paymentId, patientId]
            );

            if (paymentResult.rows.length !== 1) {
                return res.status(404).json({
                    error: "Appointment payment not found."
                });
            }

            payment = paymentResult.rows[0];

            if (payment.payment_provider !== "mtn_momo") {
                return res.status(400).json({
                    error: "This payment is not an MTN MoMo payment."
                });
            }

            if (payment.currency !== "GHS") {
                return res.status(400).json({
                    error: "Only GHS MTN MoMo payments can be resumed."
                });
            }

            if (payment.appointment_status === "Cancelled") {
                return res.status(409).json({
                    error: "Payment cannot be resumed for a cancelled appointment."
                });
            }

            if (payment.status === "Paid") {
                return res.status(409).json({
                    error: "This appointment has already been paid.",
                    payment_id: payment.id,
                    status: "Paid"
                });
            }

            if (payment.status !== "Pending") {
                return res.status(409).json({
                    error: "Only Pending appointment payments can be resumed.",
                    payment_id: payment.id,
                    status: payment.status
                });
            }

            if (
                !Number.isFinite(Number(payment.amount)) ||
                Number(payment.amount) <= 0
            ) {
                return res.status(400).json({
                    error: "The stored payment amount is invalid."
                });
            }

            // Never replace an existing MTN reference.
            if (
                payment.provider_payment_id &&
                String(payment.provider_payment_id).trim()
            ) {
                return res.json({
                    message: "An MTN request already exists. Check its status.",
                    payment_id: payment.id,
                    status: payment.status,
                    existing_reference: true,
                    requires_status_check: true
                });
            }

            const patientCountryResult = await pool.query(
                "SELECT country_of_residence FROM patients WHERE id = $1",
                [patientId]
            );

            if (patientCountryResult.rows.length !== 1) {
                return res.status(404).json({
                    error: "Patient not found."
                });
            }

            const savedCountry = String(
                patientCountryResult.rows[0].country_of_residence || ""
            ).trim();

            if (
                !savedCountry ||
                normalizeCountryOfResidence(savedCountry) !== "Ghana"
            ) {
                return res.status(400).json({
                    error: "MTN MoMo payments are available only to patients residing in Ghana."
                });
            }

            const rawPhone = String(
                req.body?.payer_msisdn || ""
            ).trim();

            let normalizedPhone = rawPhone.replace(/[\s().-]/g, "");

            if (normalizedPhone.startsWith("+")) {
                normalizedPhone = normalizedPhone.slice(1);
            }

            if (/^0[25]\d{8}$/.test(normalizedPhone)) {
                normalizedPhone = "233" + normalizedPhone.slice(1);
            }

            const isAllowedSandboxFailedTestNumber = MTN_SANDBOX_SETTLEMENT_ENABLED && normalizedPhone === "46733123450";
            if (!/^233[25]\d{8}$/.test(normalizedPhone) && !isAllowedSandboxFailedTestNumber) {
                return res.status(400).json({
                    error: "Enter a valid Ghana mobile number, such as 0241234567 or +233241234567."
                });
            }

            // Obtain credentials before claiming the payment reference.
            const accessToken = await getMtnAccessToken();

            referenceId = crypto.randomUUID();

            // Atomic claim: only one request can claim an empty reference.
            const referenceSaved = await pool.query(
                `
                UPDATE payments
                SET provider_payment_id = $1,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $2
                  AND patient_id = $3
                  AND appointment_id = $4
                  AND payment_provider = 'mtn_momo'
                  AND currency = 'GHS'
                  AND status = 'Pending'
                  AND (
                      provider_payment_id IS NULL
                      OR BTRIM(provider_payment_id) = ''
                  )
                RETURNING *
                `,
                [
                    referenceId,
                    payment.id,
                    patientId,
                    payment.appointment_id
                ]
            );

            if (referenceSaved.rowCount !== 1) {
                const latestResult = await pool.query(
                    `
                    SELECT id, status, provider_payment_id
                    FROM payments
                    WHERE id = $1
                      AND patient_id = $2
                    LIMIT 1
                    `,
                    [payment.id, patientId]
                );

                const latestPayment = latestResult.rows[0];

                if (
                    latestPayment?.provider_payment_id &&
                    String(latestPayment.provider_payment_id).trim()
                ) {
                    return res.json({
                        message: "An MTN request already exists. Check its status.",
                        payment_id: latestPayment.id,
                        status: latestPayment.status,
                        existing_reference: true,
                        requires_status_check: true
                    });
                }

                return res.status(409).json({
                    error: "The payment changed while it was being resumed. Refresh and check its status."
                });
            }

            payment = referenceSaved.rows[0];

            const externalId =
                `FRANTETT-${payment.id}-${Date.now()}`;

            mtnRequestAttempted = true;

            const mtnResponse = await fetch(
                `${MTN_BASE_URL}/collection/v1_0/requesttopay`,
                {
                    signal: AbortSignal.timeout(MTN_REQUEST_TIMEOUT_MS),
                    method: "POST",
                    headers: {
                        "Authorization": `Bearer ${accessToken}`,
                        "X-Reference-Id": referenceId,
                        "X-Callback-Url": `https://frantett-healthcare.onrender.com/api/payments/mtn/callback/${encodeURIComponent(referenceId)}/${createMtnCallbackHash(referenceId)}`,
                        "X-Target-Environment": MTN_TARGET_ENVIRONMENT,
                        "Ocp-Apim-Subscription-Key": MTN_SUBSCRIPTION_KEY,
                        "Content-Type": "application/json"
                    },
                    body: JSON.stringify({
                        amount: Number(payment.amount).toFixed(2),
                        currency: MTN_REQUEST_CURRENCY,
                        externalId,
                        payer: {
                            partyIdType: "MSISDN",
                            partyId: normalizedPhone
                        },
                        payerMessage: "FranTett Healthcare payment",
                        payeeNote: "FranTett Healthcare appointment"
                    })
                }
            );

            if (!mtnResponse.ok) {
                await logMtnProviderError("MTN resume RequestToPay failed.", mtnResponse);

                return res.status(502).json({
                    error: "The MTN payment outcome could not be confirmed. Check payment status before retrying.",
                    payment_id: payment.id,
                    status: "Pending",
                    outcome_uncertain: true
                });
            }

            return res.status(202).json({
                message: "MTN MoMo payment request accepted.",
                payment_id: payment.id,
                reference_id: referenceId,
                status: "Pending",
                existing_reference: false
            });

        } catch (error) {
            console.error(
                mtnRequestAttempted
                    ? "MTN resume outcome uncertain:"
                    : "MTN resume preparation failed:",
                error
            );

            return res.status(502).json({
                error: mtnRequestAttempted
                    ? "The MTN payment outcome could not be confirmed. Check payment status before retrying."
                    : "Unable to prepare the MTN payment request. No new payment request was submitted.",
                payment_id: payment?.id || null,
                status: payment?.status || "Pending",
                outcome_uncertain: mtnRequestAttempted
            });
        }
    }
);

/* ==========================================
   MTN MOMO - CHECK PAYMENT STATUS
   ========================================== */

/* ==========================================
   MTN MOMO - RETRY FAILED REGISTERED PAYMENT
   ========================================== */

app.post(
    "/api/payments/mtn/retry/:id",
    authenticateToken,
    requirePaymentPatientAccess,
    async (req, res) => {
        let settlementLockClient = null;
        const settlementLockKeys = [];
        const settlementLocksAcquired = [];
        let payment = null;
        let retryPayment = null;
        let mtnRequestAttempted = false;

        try {
            if (req.user?.account_type !== "patient") {
                return res.status(403).json({
                    error: "Only the registered patient can retry this payment."
                });
            }

            const patientId = Number(req.user.id);
            const paymentId = Number.parseInt(req.params.id, 10);

            if (
                !Number.isSafeInteger(patientId) ||
                patientId <= 0 ||
                !Number.isSafeInteger(paymentId) ||
                paymentId <= 0
            ) {
                return res.status(400).json({
                    error: "Invalid patient or payment ID."
                });
            }

            if (Number(req.user.id) !== patientId) {
                return res.status(403).json({
                    error: "Payment access denied."
                });
            }

            const originalResult = await pool.query(
                `
                SELECT
                    p.*,
                    a.status AS appointment_status
                FROM payments p
                LEFT JOIN appointments a
                    ON a.id = p.appointment_id
                   AND a.patient_id = p.patient_id
                WHERE p.id = $1
                  AND p.patient_id = $2
                LIMIT 1
                `,
                [paymentId, patientId]
            );

            if (originalResult.rows.length !== 1) {
                return res.status(404).json({
                    error: "Payment not found."
                });
            }

            payment = originalResult.rows[0];

            if (
                payment.appointment_id === null &&
                payment.consultation_id === null
            ) {
                return res.status(400).json({
                    error: "This payment has no valid appointment or consultation reference."
                });
            }

            if (
                payment.payment_provider !== "mtn_momo" ||
                payment.currency !== "GHS"
            ) {
                return res.status(400).json({
                    error: "Only Ghanaian MTN MoMo payments can be retried here."
                });
            }

            if (payment.status !== "Failed") {
                return res.status(409).json({
                    error: "Only failed payments can be retried. Check the current payment status."
                });
            }

            if (
                payment.appointment_id !== null &&
                String(payment.appointment_status || "").toLowerCase() === "cancelled"
            ) {
                return res.status(409).json({
                    error: "This appointment has been cancelled. A payment retry is not available."
                });
            }

            const originalAppointmentId = payment.appointment_id;
            const originalConsultationId = payment.consultation_id;

            if (originalAppointmentId !== null) {
                settlementLockKeys.push(
                    `frantett-payment:patient:${patientId}:appointment:${originalAppointmentId}`
                );
            }

            if (originalConsultationId !== null) {
                settlementLockKeys.push(
                    `frantett-payment:patient:${patientId}:consultation:${originalConsultationId}`
                );
            }

            settlementLockKeys.sort();

            settlementLockClient = await pool.connect();

            for (const lockKey of settlementLockKeys) {
                await settlementLockClient.query(
                    "SELECT pg_advisory_lock(hashtextextended($1, 0))",
                    [lockKey]
                );

                settlementLocksAcquired.push(lockKey);
            }

            /*
             * Re-read the original payment after acquiring the same
             * session locks used by the MTN callback and status routes.
             */
            const lockedOriginalResult = await pool.query(
                `
                SELECT
                    p.*,
                    a.status AS appointment_status
                FROM payments p
                LEFT JOIN appointments a
                    ON a.id = p.appointment_id
                   AND a.patient_id = p.patient_id
                WHERE p.id = $1
                  AND p.patient_id = $2
                LIMIT 1
                `,
                [paymentId, patientId]
            );

            if (lockedOriginalResult.rows.length !== 1) {
                return res.status(404).json({
                    error: "The original payment could not be found."
                });
            }

            payment = lockedOriginalResult.rows[0];

            if (
                String(payment.appointment_id) !== String(originalAppointmentId) ||
                String(payment.consultation_id) !== String(originalConsultationId)
            ) {
                return res.status(409).json({
                    error: "The payment references changed. Refresh and check the payment again."
                });
            }

            if (
                payment.payment_provider !== "mtn_momo" ||
                payment.currency !== "GHS" ||
                payment.status !== "Failed"
            ) {
                return res.status(409).json({
                    error: "The original payment is no longer eligible for retry."
                });
            }

            if (
                payment.appointment_id !== null &&
                String(payment.appointment_status || "").toLowerCase() === "cancelled"
            ) {
                return res.status(409).json({
                    error: "This appointment has been cancelled. A payment retry is not available."
                });
            }

            const referencesValid =
                await requirePaymentReferenceIntegrity(
                    req,
                    res,
                    patientId,
                    payment.appointment_id,
                    payment.consultation_id
                );

            if (!referencesValid) {
                return;
            }

            const numericAmount = Number(payment.amount);

            if (
                !Number.isFinite(numericAmount) ||
                numericAmount <= 0 ||
                !Number.isSafeInteger(Math.round(numericAmount * 100)) ||
                Math.abs(
                    numericAmount -
                    Math.round(numericAmount * 100) / 100
                ) > 1e-8
            ) {
                return res.status(400).json({
                    error: "The original payment amount is invalid. Please contact support."
                });
            }

            /*
             * Do not create a second active attempt for the same
             * appointment or consultation.
             */
            const activeSiblingResult = await pool.query(
                `
                SELECT id, status
                FROM payments
                WHERE patient_id = $1
                  AND status IN ('Pending', 'Paid')
                  AND (
                    ($2::bigint IS NOT NULL AND appointment_id = $2)
                    OR
                    ($3::bigint IS NOT NULL AND consultation_id = $3)
                  )
                ORDER BY created_at DESC, id DESC
                LIMIT 1
                `,
                [
                    patientId,
                    payment.appointment_id,
                    payment.consultation_id
                ]
            );

            if (activeSiblingResult.rows.length > 0) {
                return res.status(409).json({
                    error: "Another payment attempt is already pending or paid. Check that payment before retrying.",
                    existing_payment_id: activeSiblingResult.rows[0].id,
                    existing_status: activeSiblingResult.rows[0].status
                });
            }

            const patientCountryResult = await pool.query(
                "SELECT country_of_residence FROM patients WHERE id = $1",
                [patientId]
            );

            if (patientCountryResult.rows.length !== 1) {
                return res.status(404).json({
                    error: "Patient not found."
                });
            }

            const savedCountry = String(
                patientCountryResult.rows[0].country_of_residence || ""
            ).trim();

            if (
                !savedCountry ||
                normalizeCountryOfResidence(savedCountry) !== "Ghana"
            ) {
                return res.status(400).json({
                    error: "MTN MoMo payments are available only to patients residing in Ghana."
                });
            }

            const rawPhone = String(
                req.body?.payer_msisdn || ""
            ).trim();

            let normalizedPhone = rawPhone.replace(/[\s().-]/g, "");

            if (normalizedPhone.startsWith("+")) {
                normalizedPhone = normalizedPhone.slice(1);
            }

            if (/^0[25]\d{8}$/.test(normalizedPhone)) {
                normalizedPhone = "233" + normalizedPhone.slice(1);
            }

            const isAllowedSandboxFailedTestNumber =
                MTN_SANDBOX_SETTLEMENT_ENABLED &&
                normalizedPhone === "46733123450";

            if (
                !/^233[25]\d{8}$/.test(normalizedPhone) &&
                !isAllowedSandboxFailedTestNumber
            ) {
                return res.status(400).json({
                    error: "Enter a valid Ghana mobile number, such as 0241234567 or +233241234567."
                });
            }

            /*
             * Obtain credentials before creating a new payment attempt.
             * This avoids creating an orphan attempt when credentials fail.
             */
            const accessToken = await getMtnAccessToken();

            const referenceId = crypto.randomUUID();

            const retryDescription =
                `${payment.description || "FranTett Healthcare MTN MoMo payment"} (retry of payment ${payment.id})`;

            /*
             * Create a separate Pending payment row.
             * The original Failed payment is never modified.
             * Save the fresh provider reference in the same INSERT,
             * before any RequestToPay network request is attempted.
             */
            const newPaymentResult = await pool.query(
                `
                INSERT INTO payments (
                    patient_id,
                    appointment_id,
                    consultation_id,
                    amount,
                    currency,
                    payment_method,
                    payment_provider,
                    status,
                    description,
                    provider_payment_id
                )
                VALUES ($1, $2, $3, $4, 'GHS', 'mobile_money', 'mtn_momo', 'Pending', $5, $6)
                RETURNING *
                `,
                [
                    patientId,
                    payment.appointment_id,
                    payment.consultation_id,
                    Math.round(numericAmount * 100) / 100,
                    retryDescription,
                    referenceId
                ]
            );

            if (newPaymentResult.rows.length !== 1) {
                throw new Error("The new MTN retry payment could not be created.");
            }

            const newPayment = newPaymentResult.rows[0];
            retryPayment = newPayment;

            const externalId =
                `FRANTETT-${newPayment.id}-${Date.now()}`;

            /*
             * From this point onward, a network error or provider error
             * is treated as uncertain. Never automatically create
             * another attempt after RequestToPay may have been sent.
             */
            mtnRequestAttempted = true;

            const mtnResponse = await fetch(
                `${MTN_BASE_URL}/collection/v1_0/requesttopay`,
                {
                    signal: AbortSignal.timeout(MTN_REQUEST_TIMEOUT_MS),
                    method: "POST",
                    headers: {
                        "Authorization": `Bearer ${accessToken}`,
                        "X-Reference-Id": referenceId,
                        "X-Callback-Url": `https://frantett-healthcare.onrender.com/api/payments/mtn/callback/${encodeURIComponent(referenceId)}/${createMtnCallbackHash(referenceId)}`,
                        "X-Target-Environment": MTN_TARGET_ENVIRONMENT,
                        "Ocp-Apim-Subscription-Key": MTN_SUBSCRIPTION_KEY,
                        "Content-Type": "application/json"
                    },
                    body: JSON.stringify({
                        amount: Number(newPayment.amount).toFixed(2),
                        currency: MTN_REQUEST_CURRENCY,
                        externalId,
                        payer: {
                            partyIdType: "MSISDN",
                            partyId: normalizedPhone
                        },
                        payerMessage: "FranTett Healthcare payment",
                        payeeNote: "FranTett Healthcare payment retry"
                    })
                }
            );

            if (!mtnResponse.ok) {
                await logMtnProviderError(
                    "MTN retry RequestToPay failed.",
                    mtnResponse
                );

                return res.status(502).json({
                    error: "The MTN payment outcome could not be confirmed. Check the new payment status before trying again.",
                    payment_id: newPayment.id,
                    reference_id: referenceId,
                    status: "Pending",
                    outcome_uncertain: true
                });
            }

            return res.status(202).json({
                message: "A new MTN MoMo payment request has been submitted.",
                payment_id: newPayment.id,
                original_payment_id: payment.id,
                reference_id: referenceId,
                status: "Pending",
                outcome_uncertain: false
            });

        } catch (error) {
            console.error(
                mtnRequestAttempted
                    ? "MTN retry outcome uncertain:"
                    : "MTN retry preparation failed:",
                error
            );

            /*
             * If the new row exists but RequestToPay was definitely
             * not attempted, mark only that new row Failed.
             * If submission may have occurred, leave it Pending.
             */
            if (retryPayment && !mtnRequestAttempted) {
                try {
                    await pool.query(
                        `
                        UPDATE payments
                        SET status = 'Failed',
                            updated_at = CURRENT_TIMESTAMP
                        WHERE id = $1
                          AND patient_id = $2
                          AND payment_provider = 'mtn_momo'
                          AND status = 'Pending'
                        `,
                        [retryPayment.id, retryPayment.patient_id]
                    );
                } catch (updateError) {
                    console.error(
                        "Unable to mark unsubmitted MTN retry as Failed:",
                        updateError
                    );
                }
            }

            return res.status(502).json({
                error: mtnRequestAttempted
                    ? "The MTN payment outcome could not be confirmed. Check the new payment status before trying again."
                    : "Unable to prepare the MTN retry. No new MTN payment request was submitted.",
                payment_id: retryPayment?.id || null,
                status: mtnRequestAttempted ? "Pending" : null,
                outcome_uncertain: mtnRequestAttempted
            });

        } finally {
            let lockReleaseError = null;

            if (settlementLockClient) {
                for (
                    let i = settlementLocksAcquired.length - 1;
                    i >= 0;
                    i--
                ) {
                    const lockKey = settlementLocksAcquired[i];

                    try {
                        const unlockResult =
                            await settlementLockClient.query(
                                "SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked",
                                [lockKey]
                            );

                        if (unlockResult.rows[0]?.unlocked !== true) {
                            throw new Error(
                                "The MTN retry advisory lock was not released."
                            );
                        }

                    } catch (unlockError) {
                        lockReleaseError = unlockError;

                        console.error(
                            "MTN retry advisory lock release error:",
                            unlockError
                        );

                        break;
                    }
                }

                settlementLockClient.release(lockReleaseError || undefined);
            }
        }
    }
);

app.get(
    "/api/payments/mtn/status/:id",
    authenticateToken,
    requirePaymentPatientAccess,
    async (req, res) => {
        let settlementLockClient = null;
        const settlementLockKeys = [];
        const settlementLocksAcquired = [];

        try {

            /*
             * Find our internal payment record.
             */
           const paymentResult = await pool.query(
    `
    SELECT *
    FROM payments
    WHERE id = $1::integer
      AND payment_provider = 'mtn_momo'
    `,
    [req.params.id]
);

            if (paymentResult.rows.length === 0) {
                return res.status(404).json({
                    error:
                        "MTN MoMo payment not found."
                });
            }

            let payment = paymentResult.rows[0];

            if (payment.appointment_id !== null &&
                payment.appointment_id !== undefined) {
                settlementLockKeys.push(
                    `frantett-payment:patient:${payment.patient_id}:appointment:${payment.appointment_id}`
                );
            }

            if (payment.consultation_id !== null &&
                payment.consultation_id !== undefined) {
                settlementLockKeys.push(
                    `frantett-payment:patient:${payment.patient_id}:consultation:${payment.consultation_id}`
                );
            }

            settlementLockKeys.sort();

            if (settlementLockKeys.length > 0) {
                settlementLockClient = await pool.connect();

                for (const lockKey of settlementLockKeys) {
                    await settlementLockClient.query(
                        "SELECT pg_advisory_lock(hashtextextended($1, 0))",
                        [lockKey]
                    );

                    settlementLocksAcquired.push(lockKey);
                }

                const lockedPaymentResult = await settlementLockClient.query(
                    `
                    SELECT *
                    FROM payments
                    WHERE id = $1::integer
                      AND patient_id = $2::integer
                      AND payment_provider = 'mtn_momo'
                    LIMIT 1
                    `,
                    [payment.id, payment.patient_id]
                );

                if (lockedPaymentResult.rows.length !== 1) {
                    return res.status(404).json({
                        error: "MTN MoMo payment not found."
                    });
                }

                payment = lockedPaymentResult.rows[0];
            }

            if (!payment.provider_payment_id) {
                return res.status(400).json({
                    error:
                        "MTN transaction reference is missing."
                });
            }

            const accessToken =
                await getMtnAccessToken();

            const mtnResponse = await fetch(
                `${MTN_BASE_URL}/collection/v1_0/requesttopay/${payment.provider_payment_id}`,
                {
                    signal: AbortSignal.timeout(MTN_REQUEST_TIMEOUT_MS),
                    method: "GET",

                    headers: {
                        "Authorization":
                            `Bearer ${accessToken}`,

                        "X-Target-Environment":
                            MTN_TARGET_ENVIRONMENT,

                        "Ocp-Apim-Subscription-Key":
                            MTN_SUBSCRIPTION_KEY
                    }
                }
            );

            if (!mtnResponse.ok) {

                await logMtnProviderError("MTN registered payment status request failed.", mtnResponse);

                return res.status(502).json({
                    error:
                        "Unable to retrieve MTN MoMo payment status.",
                    mtn_status:
                        mtnResponse.status
                });
            }

            const mtnData =
                await mtnResponse.json();

            const mtnStatus =
                String(mtnData.status || "")
                    .toUpperCase();

            if (!["SUCCESSFUL", "FAILED", "PENDING"].includes(mtnStatus)) {
                console.error(
                    "MTN returned an unrecognized payment status:",
                    mtnStatus
                );

                return res.status(502).json({
                    error: "MTN returned an unrecognized payment status. The local payment record was not changed.",
                    mtn_status: mtnStatus,
                    payment_id: payment.id
                });
            }
            if (MTN_IS_SANDBOX && !MTN_SANDBOX_SETTLEMENT_ENABLED) {
                return res.status(409).json({
                    error: `MTN sandbox simulation: ${mtnStatus}. No actual payment was confirmed and the local payment record was not changed.`,
                    sandbox: true,
                    sandbox_status: mtnStatus
                });
            }

            if (mtnStatus === "SUCCESSFUL") {
                const toMinorUnits = (value) => {
                    if (typeof value !== "string" && typeof value !== "number") {
                        return null;
                    }

                    const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));

                    if (!match) {
                        return null;
                    }

                    return BigInt(match[1]) * 100n +
                        BigInt((match[2] || "").padEnd(2, "0"));
                };

                const expectedAmount = toMinorUnits(payment.amount);
                const confirmedAmount = toMinorUnits(mtnData.amount);

                if (
                    expectedAmount === null ||
                    expectedAmount <= 0n ||
                    confirmedAmount === null ||
                    confirmedAmount !== expectedAmount ||
                    payment.currency !== "GHS" ||
                    mtnData.currency !== MTN_REQUEST_CURRENCY
                ) {
                    console.error("MTN payment amount or currency verification failed.");

                    return res.status(502).json({
                        error: "MTN payment amount or currency could not be verified. The local payment record was not changed."
                    });
                }
            }

            if (mtnStatus === "SUCCESSFUL") {
                const conflictingPaymentResult = await pool.query(
                    `
                    SELECT id, status
                    FROM payments
                    WHERE patient_id = $1
                      AND id <> $2
                      AND status IN ('Pending', 'Paid')
                      AND (
                        ($3::bigint IS NOT NULL AND appointment_id = $3)
                        OR
                        ($4::bigint IS NOT NULL AND consultation_id = $4)
                      )
                    ORDER BY created_at DESC, id DESC
                    LIMIT 1
                    `,
                    [
                        payment.patient_id,
                        payment.id,
                        payment.appointment_id || null,
                        payment.consultation_id || null
                    ]
                );

                if (conflictingPaymentResult.rows.length > 0) {
                    const conflictingPayment = conflictingPaymentResult.rows[0];

                    console.error("MTN status success requires payment reconciliation.", {
                        paymentId: payment.id,
                        conflictingPaymentId: conflictingPayment.id,
                        conflictingPaymentStatus: conflictingPayment.status,
                        patientId: payment.patient_id
                    });

                    return res.status(409).json({
                        error: "Another payment attempt is pending or already paid. This MTN result requires reconciliation.",
                        reconciliation_required: true
                    });
                }
            }

            let localStatus =
                payment.status;

            if (payment.status === "Paid") {
                localStatus = "Paid";
            } else if (mtnStatus === "SUCCESSFUL") {
                localStatus = "Paid";
            } else if (mtnStatus === "FAILED") {
                localStatus = "Failed";
            } else if (
                mtnStatus === "PENDING" &&
                payment.status !== "Failed"
            ) {
                localStatus = "Pending";
            }

            const updatedPayment =
    await pool.query(
        `
        UPDATE payments
        SET
            status = CASE
                WHEN status = 'Paid' THEN 'Paid'
                WHEN status = 'Failed' AND $1::varchar = 'Pending' THEN 'Failed'
                ELSE $1::varchar
            END,
            transaction_id = CASE
                WHEN $2::boolean THEN COALESCE(NULLIF(BTRIM(transaction_id), ''), NULLIF(BTRIM($3::varchar), ''))
                ELSE transaction_id
            END,
            paid_at = CASE WHEN status = 'Paid' OR $1::varchar = 'Paid' THEN COALESCE(paid_at, CURRENT_TIMESTAMP) ELSE paid_at END,
            updated_at =
                CURRENT_TIMESTAMP
        WHERE id = $4::integer
          AND patient_id = $5::integer
          AND payment_provider = 'mtn_momo'
          AND provider_payment_id = $6
          AND (NOT $2::boolean OR NULLIF(BTRIM($3::varchar), '') IS NULL
                   OR NULLIF(BTRIM(transaction_id), '') IS NULL
                   OR BTRIM(transaction_id) = BTRIM($3::varchar))
        RETURNING *
        `,
                    [
                        localStatus,
                        mtnStatus === "SUCCESSFUL",
                        String(mtnData.financialTransactionId || '').trim() || null,
                        payment.id,
                        payment.patient_id,
                        payment.provider_payment_id
                    ]
                );

            if (updatedPayment.rows.length !== 1) {
                return res.status(409).json({
                    error: "Payment status could not be updated. Please check again."
                });
            }
            if (updatedPayment.rows[0]?.status === "Paid") {
                try {
                    const guestLinkResult = await pool.query(
                        `
                        UPDATE appointment_payment_links
                        SET used_at = COALESCE(used_at, CURRENT_TIMESTAMP),
                            updated_at = CURRENT_TIMESTAMP
                        WHERE payment_id = $1
                          AND appointment_id = $2
                          AND patient_id = $3
                        RETURNING appointment_id
                        `,
                        [payment.id, payment.appointment_id, payment.patient_id]
                    );

                    if (guestLinkResult.rows.length > 0) {
                        const recipientResult = await pool.query(
                            "SELECT email FROM patients WHERE id = $1 LIMIT 1",
                            [payment.patient_id]
                        );
                        const receiptEmail = String(
                            recipientResult.rows[0]?.email || ""
                        ).trim().toLowerCase();

                        if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(receiptEmail)) {
                            await pool.query(
                                `
                                INSERT INTO appointment_payment_notifications
                                    (appointment_id, payment_id, notification_type, recipient_email, status)
                                VALUES ($1, $2, 'Receipt', $3, 'Pending')
                                ON CONFLICT (payment_id, notification_type) DO NOTHING
                                `,
                                [payment.appointment_id, payment.id, receiptEmail]
                            );
                        } else {
                            console.error("Guest MTN receipt not queued: invalid patient email for payment:", payment.id);
                        }
                    }
                } catch (notificationError) {
                    console.error("Guest MTN receipt queueing error for payment:", payment.id, notificationError.message);
                }
            }

            res.json({
                payment:
                    updatedPayment.rows[0],
                mtn_status: mtnStatus
            });

        } catch (error) {

            console.error(
                "MTN MoMo status error:",
                error
            );

            res.status(500).json({
                error:
                    "Failed to check MTN MoMo payment status."
            });
        } finally {
            if (settlementLockClient) {
                let unlockFailed = false;

                for (const lockKey of settlementLocksAcquired.reverse()) {
                    try {
                        const unlockResult = await settlementLockClient.query(
                            "SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked",
                            [lockKey]
                        );

                        if (unlockResult.rows[0]?.unlocked !== true) {
                            unlockFailed = true;
                            console.error(
                                "MTN status advisory lock was not released:",
                                lockKey
                            );
                        }
                    } catch (unlockError) {
                        unlockFailed = true;
                        console.error(
                            "MTN status advisory lock cleanup failed:",
                            unlockError.message
                        );
                        break;
                    }
                }

                settlementLockClient.release(
                    unlockFailed
                        ? new Error("MTN status advisory lock cleanup failed.")
                        : undefined
                );
            }
        }
    }
);


/* UPDATE PAYMENT STATUS - DISABLED FOR SECURITY */

/*
 * Payment status must not be changed using caller-supplied values.
 * Stripe and MTN MoMo continue to use their existing provider
 * confirmation workflows. A dedicated offline-payment workflow
 * can be implemented separately if required.
 */
app.patch(
    "/api/payments/:id/status",
    (req, res) => {
        return res.status(410).json({
            error: "Manual payment status updates are disabled. Use the appropriate payment provider workflow."
        });
    }
);


/* ==========================================
   STRIPE - VERIFY PAYMENT STATUS
   ========================================== */
app.get(
    "/api/payments/:id/stripe-status",
    authenticateToken,
    requirePaymentPatientAccess,
    async (req, res) => {
        try {
            const paymentId = Number.parseInt(req.params.id, 10);
            const sessionId = String(req.query.session_id || "").trim();

            if (!Number.isSafeInteger(paymentId) || paymentId <= 0) {
                return res.status(400).json({ error: "Invalid payment ID." });
            }

            if (!sessionId || sessionId.length > 255) {
                return res.status(400).json({
                    error: "A valid Stripe session ID is required."
                });
            }

            const result = await pool.query(
                `
                SELECT
                    id, patient_id, appointment_id, consultation_id,
                    amount, currency, status, provider_payment_id
                FROM payments
                WHERE id = $1
                  AND payment_provider = 'stripe'
                LIMIT 1
                `,
                [paymentId]
            );

            if (result.rows.length === 0) {
                return res.status(404).json({
                    error: "Stripe payment not found."
                });
            }

            const payment = result.rows[0];

            if (
                payment.provider_payment_id &&
                payment.provider_payment_id !== sessionId
            ) {
                return res.status(404).json({
                    error: "Stripe payment session not found."
                });
            }

            // Ask Stripe directly for the session's current state.
            const session =
                await stripe.checkout.sessions.retrieve(sessionId);

            const metadata = session.metadata || {};
            const metadataMatches =
                session.id === sessionId &&
                session.mode === "payment" &&
                metadata.payment_id === String(payment.id) &&
                metadata.patient_id === String(payment.patient_id) &&
                metadata.appointment_id ===
                    String(payment.appointment_id ?? "") &&
                metadata.consultation_id ===
                    String(payment.consultation_id ?? "");

            const amountNumber = Number(payment.amount);
            const expectedAmountMinor = Math.round(amountNumber * 100);
            const storedCurrency =
                String(payment.currency || "").toUpperCase();
            const sessionCurrency =
                String(session.currency || "").toUpperCase();

            if (
                !metadataMatches ||
                !Number.isFinite(amountNumber) ||
                !Number.isSafeInteger(expectedAmountMinor) ||
                !Number.isSafeInteger(session.amount_total) ||
                session.amount_total !== expectedAmountMinor ||
                !storedCurrency ||
                sessionCurrency !== storedCurrency
            ) {
                return res.status(404).json({
                    error: "Stripe payment session could not be verified."
                });
            }

            const isPaid = session.payment_status === "paid";
            const paymentIntentId =
                typeof session.payment_intent === "string"
                    ? session.payment_intent
                    : session.payment_intent?.id || null;

            // Link only a verified session. Do not downgrade a Paid payment.
            const updateResult = await pool.query(
                `
                UPDATE payments
                SET
                    provider_payment_id = $1,
                    status = CASE
                        WHEN $2::boolean THEN 'Paid'
                        ELSE status
                    END,
                    transaction_id = CASE
                        WHEN $2::boolean
                            THEN COALESCE($3, transaction_id)
                        ELSE transaction_id
                    END,
                    paid_at = CASE
                        WHEN $2::boolean
                            THEN COALESCE(paid_at, CURRENT_TIMESTAMP)
                        ELSE paid_at
                    END,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $4
                  AND payment_provider = 'stripe'
                  AND patient_id = $5
                  AND appointment_id IS NOT DISTINCT FROM $6
                  AND consultation_id IS NOT DISTINCT FROM $7
                  AND amount = $8
                  AND UPPER(currency) = UPPER($9)
                  AND (
                      provider_payment_id IS NULL
                      OR provider_payment_id = $1
                  )
                  AND status IN ('Pending', 'Failed', 'Paid')
                RETURNING id, status
                `,
                [
                    session.id,
                    isPaid,
                    paymentIntentId,
                    payment.id,
                    payment.patient_id,
                    payment.appointment_id,
                    payment.consultation_id,
                    payment.amount,
                    payment.currency
                ]
            );

            if (updateResult.rows.length === 0) {
                return res.status(409).json({
                    error: "Payment changed during verification. Please check again."
                });
            }

            return res.json({
                payment_id: updateResult.rows[0].id,
                status: updateResult.rows[0].status
            });
        } catch (error) {
            console.error(
                "Stripe payment status verification error:",
                error.message
            );
            return res.status(500).json({
                error: "Unable to verify payment status."
            });
        }
    }
);
// ==========================================

// ==========================================
// GUEST PAYMENT - CREATE MTN MOMO REQUEST
// ==========================================
app.post("/api/guest-payments/:token/mtn-create-request", async (req, res) => {
    try {
        const token = String(req.params.token || "").trim();

        if (!/^[a-f0-9]{64}$/i.test(token)) {
            return res.status(400).json({ error: "Invalid payment link." });
        }

        const rawPhone = String(req.body?.payer_msisdn || "").trim();
        let normalizedPhone = rawPhone.replace(/[\s().-]/g, "");

        if (normalizedPhone.startsWith("+")) {
            normalizedPhone = normalizedPhone.slice(1);
        }

        if (/^0[25]\d{8}$/.test(normalizedPhone)) {
            normalizedPhone = "233" + normalizedPhone.slice(1);
        }

        const isAllowedSandboxFailedTestNumber = MTN_SANDBOX_SETTLEMENT_ENABLED && normalizedPhone === "46733123450";
        if (!/^233[25]\d{8}$/.test(normalizedPhone) && !isAllowedSandboxFailedTestNumber) {
            return res.status(400).json({
                error: "Enter a valid Ghana mobile number, such as 0241234567 or +233241234567."
            });
        }

        const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

        const result = await pool.query(
            `
            SELECT
                l.id AS link_id,
                l.expires_at,
                p.id AS payment_id,
                p.patient_id,
                p.appointment_id,
                p.consultation_id,
                p.amount,
                p.currency,
                p.payment_provider,
                p.status,
                p.provider_payment_id,
                pt.country_of_residence
            FROM appointment_payment_links l
            INNER JOIN payments p
                ON p.id = l.payment_id
               AND p.patient_id = l.patient_id
               AND p.appointment_id = l.appointment_id
            INNER JOIN appointments a
                ON a.id = l.appointment_id
               AND a.patient_id = l.patient_id
            INNER JOIN patients pt
                ON pt.id = l.patient_id
            WHERE l.token_hash = $1
              AND l.used_at IS NULL
              AND l.expires_at > CURRENT_TIMESTAMP
            LIMIT 1
            `,
            [tokenHash]
        );

        if (result.rows.length !== 1) {
            return res.status(404).json({
                error: "This payment link is invalid, expired or already used."
            });
        }

        const payment = result.rows[0];
        const country = normalizeCountryOfResidence(
            String(payment.country_of_residence || "").trim()
        );

        if (
            country !== "Ghana" ||
            payment.payment_provider !== "mtn_momo" ||
            String(payment.currency).toUpperCase() !== "GHS" ||
            Number(payment.amount) !== 100
        ) {
            return res.status(400).json({
                error: "This payment link is not eligible for Ghana MTN MoMo payment."
            });
        }

        if (payment.status !== "Pending") {
            return res.status(409).json({
                error: "This payment is no longer pending.",
                payment_id: payment.payment_id,
                status: payment.status
            });
        }

        if (payment.provider_payment_id) {
            return res.status(409).json({
                error: "An MTN payment request already exists. Check its status instead of submitting another request.",
                payment_id: payment.payment_id,
                status: payment.status,
                reference_exists: true
            });
        }

        const accessToken = await getMtnAccessToken();
        const referenceId = crypto.randomUUID();
        const externalId = `FRANTETT-${payment.payment_id}-${Date.now()}`;

        const referenceSaved = await pool.query(
            `
            UPDATE payments
            SET provider_payment_id = $1,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $2
              AND patient_id = $3
              AND appointment_id = $4
              AND payment_provider = 'mtn_momo'
              AND status = 'Pending'
              AND provider_payment_id IS NULL
            RETURNING id
            `,
            [
                referenceId,
                payment.payment_id,
                payment.patient_id,
                payment.appointment_id
            ]
        );

        if (referenceSaved.rowCount !== 1) {
            return res.status(409).json({
                error: "The payment changed or another request has already been started. Check payment status before retrying."
            });
        }

        let mtnRequestAttempted = true;

        try {
            const mtnResponse = await fetch(
                `${MTN_BASE_URL}/collection/v1_0/requesttopay`,
                {
                    signal: AbortSignal.timeout(MTN_REQUEST_TIMEOUT_MS),
                    method: "POST",
                    headers: {
                        "Authorization": `Bearer ${accessToken}`,
                        "X-Reference-Id": referenceId,
                        "X-Callback-Url": `https://frantett-healthcare.onrender.com/api/payments/mtn/callback/${encodeURIComponent(referenceId)}/${createMtnCallbackHash(referenceId)}`,
                        "X-Target-Environment": MTN_TARGET_ENVIRONMENT,
                        "Ocp-Apim-Subscription-Key": MTN_SUBSCRIPTION_KEY,
                        "Content-Type": "application/json"
                    },
                    body: JSON.stringify({
                        amount: Number(payment.amount).toFixed(2),
                        currency: MTN_REQUEST_CURRENCY,
                        externalId,
                        payer: {
                            partyIdType: "MSISDN",
                            partyId: normalizedPhone
                        },
                        payerMessage: "FranTett Healthcare payment",
                        payeeNote: "FranTett Healthcare"
                    })
                }
            );

            if (!mtnResponse.ok) {
                console.error(
                    "Guest MTN RequestToPay returned HTTP status:",
                    mtnResponse.status
                );

                return res.status(502).json({
                    error: "MTN payment outcome could not be confirmed. Check payment status before retrying.",
                    payment_id: payment.payment_id,
                    reference_id: referenceId,
                    status: "Pending",
                    outcome_uncertain: true
                });
            }

            return res.status(202).json({
                message: "MTN MoMo payment request accepted.",
                payment_id: payment.payment_id,
                reference_id: referenceId,
                status: "Pending"
            });

        } catch (mtnError) {
            console.error(
                mtnRequestAttempted
                    ? "Guest MTN outcome uncertain; payment remains pending:"
                    : "Guest MTN preparation failed:",
                mtnError.message
            );

            return res.status(502).json({
                error: "MTN payment outcome could not be confirmed. Check payment status before retrying.",
                payment_id: payment.payment_id,
                reference_id: referenceId,
                status: "Pending",
                outcome_uncertain: true
            });
        }

    } catch (error) {
        console.error("Guest MTN create-request error:", error.message);

        return res.status(500).json({
            error: "Unable to prepare the MTN MoMo payment request."
        });
    }
});


// ==========================================
// GUEST PAYMENT - CHECK MTN MOMO STATUS
// ==========================================
app.get("/api/guest-payments/:token/mtn-status", async (req, res) => {
    try {
        const token = String(req.params.token || "").trim();

        if (!/^[a-f0-9]{64}$/i.test(token)) {
            return res.status(400).json({ error: "Invalid payment link." });
        }

        const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

        const result = await pool.query(
            `
            SELECT
                l.id AS link_id,
                l.used_at,
                l.expires_at,
                p.id AS payment_id,
                p.patient_id,
                p.appointment_id,
                p.amount,
                p.currency,
                p.payment_provider,
                p.status,
                p.provider_payment_id
            FROM appointment_payment_links l
            INNER JOIN payments p
                ON p.id = l.payment_id
               AND p.patient_id = l.patient_id
               AND p.appointment_id = l.appointment_id
            INNER JOIN appointments a
                ON a.id = l.appointment_id
               AND a.patient_id = l.patient_id
            INNER JOIN patients pt
                ON pt.id = l.patient_id
            WHERE l.token_hash = $1
            LIMIT 1
            `,
            [tokenHash]
        );

        if (result.rows.length !== 1) {
            return res.status(404).json({
                error: "Payment link not found."
            });
        }

        const payment = result.rows[0];

        if (
            payment.payment_provider !== "mtn_momo" ||
            String(payment.currency).toUpperCase() !== "GHS" ||
            Number(payment.amount) !== 100
        ) {
            return res.status(400).json({
                error: "This is not a valid MTN MoMo payment."
            });
        }

        if (!payment.provider_payment_id) {
            return res.status(400).json({
                error: "No MTN payment request has been started yet.",
                payment_id: payment.payment_id,
                status: payment.status
            });
        }

        const accessToken = await getMtnAccessToken();

        const mtnResponse = await fetch(
            `${MTN_BASE_URL}/collection/v1_0/requesttopay/${payment.provider_payment_id}`,
            {
                signal: AbortSignal.timeout(MTN_REQUEST_TIMEOUT_MS),
                method: "GET",
                headers: {
                    "Authorization": `Bearer ${accessToken}`,
                    "X-Target-Environment": MTN_TARGET_ENVIRONMENT,
                    "Ocp-Apim-Subscription-Key": MTN_SUBSCRIPTION_KEY
                }
            }
        );

        if (!mtnResponse.ok) {
            await logMtnProviderError("Guest MTN status request failed.", mtnResponse);

            return res.status(502).json({
                error: "Unable to retrieve MTN payment status.",
                payment_id: payment.payment_id
            });
        }

        const mtnData = await mtnResponse.json();
        const mtnStatus = String(mtnData.status || "").toUpperCase();

        if (!["SUCCESSFUL", "FAILED", "PENDING"].includes(mtnStatus)) {
            console.error("Guest MTN returned an unrecognized status:", mtnStatus);

            return res.status(502).json({
                error: "MTN returned an unrecognized payment status. The local payment was not changed.",
                payment_id: payment.payment_id,
                mtn_status: mtnStatus
            });
        }

        if (MTN_IS_SANDBOX && !MTN_SANDBOX_SETTLEMENT_ENABLED) {
            return res.status(409).json({
                error: `MTN sandbox simulation: ${mtnStatus}. No actual payment was confirmed and the local payment record was not changed.`,
                sandbox: true,
                sandbox_status: mtnStatus
            });
        }

        if (mtnStatus === "SUCCESSFUL") {
            const toMinorUnits = (value) => {
                if (typeof value !== "string" && typeof value !== "number") {
                    return null;
                }

                const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));

                if (!match) {
                    return null;
                }

                return BigInt(match[1]) * 100n +
                    BigInt((match[2] || "").padEnd(2, "0"));
            };

            const expectedAmount = toMinorUnits(payment.amount);
            const confirmedAmount = toMinorUnits(mtnData.amount);

            if (
                expectedAmount === null ||
                expectedAmount <= 0n ||
                confirmedAmount === null ||
                confirmedAmount !== expectedAmount ||
                payment.currency !== "GHS" ||
                mtnData.currency !== MTN_REQUEST_CURRENCY
            ) {
                console.error("MTN payment amount or currency verification failed.");

                return res.status(502).json({
                    error: "MTN payment amount or currency could not be verified. The local payment record was not changed."
                });
            }
        }

        let localStatus = payment.status;

        if (payment.status === "Paid") {
            localStatus = "Paid";
        } else if (mtnStatus === "SUCCESSFUL") {
            localStatus = "Paid";
        } else if (mtnStatus === "FAILED") {
            localStatus = "Failed";
        } else if (mtnStatus === "PENDING" && payment.status !== "Failed") {
            localStatus = "Pending";
        }

        const updatedPayment = await pool.query(
            `
            UPDATE payments
            SET
                status = CASE
                    WHEN status = 'Paid' THEN 'Paid'
                    WHEN status = 'Failed' AND $1::varchar = 'Pending' THEN 'Failed'
                    ELSE $1::varchar
                END,
                transaction_id = CASE
                    WHEN $2::boolean THEN COALESCE(NULLIF(BTRIM(transaction_id), ''), NULLIF(BTRIM($3::varchar), ''))
                    ELSE transaction_id
                END,
                paid_at = CASE
                    WHEN status = 'Paid' OR $1::varchar = 'Paid'
                    THEN COALESCE(paid_at, CURRENT_TIMESTAMP)
                    ELSE paid_at
                END,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $4
              AND patient_id = $5
              AND appointment_id = $6
              AND payment_provider = 'mtn_momo'
              AND provider_payment_id = $7
              AND (NOT $2::boolean OR NULLIF(BTRIM($3::varchar), '') IS NULL
                   OR NULLIF(BTRIM(transaction_id), '') IS NULL
                   OR BTRIM(transaction_id) = BTRIM($3::varchar))
            RETURNING id, status, amount, currency, paid_at
            `,
            [
                localStatus,
                mtnStatus === "SUCCESSFUL",
                String(mtnData.financialTransactionId || '').trim() || null,
                payment.payment_id,
                payment.patient_id,
                payment.appointment_id,
                payment.provider_payment_id
            ]
        );

        if (updatedPayment.rows.length !== 1) {
            return res.status(409).json({
                error: "The payment could not be updated. Please check again."
            });
        }

        if (updatedPayment.rows[0].status === "Paid") {
            try {
                await pool.query(
                    `
                    UPDATE appointment_payment_links
                    SET used_at = COALESCE(used_at, CURRENT_TIMESTAMP),
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = $1
                      AND payment_id = $2
                      AND appointment_id = $3
                      AND patient_id = $4
                    `,
                    [
                        payment.link_id,
                        payment.payment_id,
                        payment.appointment_id,
                        payment.patient_id
                    ]
                );

                const recipientResult = await pool.query(
                    "SELECT email FROM patients WHERE id = $1 LIMIT 1",
                    [payment.patient_id]
                );

                const receiptEmail = String(
                    recipientResult.rows[0]?.email || ""
                ).trim().toLowerCase();

                if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(receiptEmail)) {
                    await pool.query(
                        `
                        INSERT INTO appointment_payment_notifications
                            (appointment_id, payment_id, notification_type, recipient_email, status)
                        VALUES ($1, $2, 'Receipt', $3, 'Pending')
                        ON CONFLICT (payment_id, notification_type) DO NOTHING
                        `,
                        [
                            payment.appointment_id,
                            payment.payment_id,
                            receiptEmail
                        ]
                    );
                } else {
                    console.error(
                        "Guest MTN receipt not queued: invalid patient email for payment:",
                        payment.payment_id
                    );
                }
            } catch (notificationError) {
                console.error(
                    "Guest MTN receipt queueing error:",
                    payment.payment_id,
                    notificationError.message
                );
            }
        }

        return res.json({
            payment: updatedPayment.rows[0],
            mtn_status: mtnStatus,
            is_matching_patient: await isMatchingPatientSession(
                req,
                payment.patient_id
            )
        });

    } catch (error) {
        console.error("Guest MTN status error:", error.message);

        return res.status(500).json({
            error: "Unable to check the MTN MoMo payment status."
        });
    }
});

// MTN MOMO CALLBACK RECEIVER
// Verifies notifications directly with MTN. Never trusts callback body.
const handleMtnCallback = async (req, res) => {
    let settlementLockClient = null;
    const settlementLockKeys = [];
    const settlementLocksAcquired = [];

    try {
        console.log("MTN callback received.", {
            method: req.method,
            hasReference: Boolean(req.params.referenceId),
            receivedAt: new Date().toISOString()
        });
        const referenceId = String(
            req.params.referenceId || ""
        ).trim();
        const callbackHash = String(req.params.callbackHash || "").trim();

        if (!isValidMtnCallbackHash(referenceId, callbackHash)) {
            return res.status(401).json({
                error: "Invalid MTN callback authentication."
            });
        }

        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(referenceId)) {
            return res.status(400).json({
                error: "Invalid MTN payment reference."
            });
        }

        const paymentResult = await pool.query(
            `
            SELECT
                id,
                status,
                payment_provider,
                provider_payment_id,
                amount,
                currency,
                patient_id,
                appointment_id,
                consultation_id
            FROM payments
            WHERE provider_payment_id = $1
              AND payment_provider = 'mtn_momo'
            LIMIT 1
            `,
            [referenceId]
        );

        if (paymentResult.rows.length !== 1) {
            return res.status(404).json({
                error: "Payment reference not found."
            });
        }

        let payment = paymentResult.rows[0];

        if (payment.appointment_id !== null &&
            payment.appointment_id !== undefined) {
            settlementLockKeys.push(
                `frantett-payment:patient:${payment.patient_id}:appointment:${payment.appointment_id}`
            );
        }

        if (payment.consultation_id !== null &&
            payment.consultation_id !== undefined) {
            settlementLockKeys.push(
                `frantett-payment:patient:${payment.patient_id}:consultation:${payment.consultation_id}`
            );
        }

        settlementLockKeys.sort();

        if (settlementLockKeys.length > 0) {
            settlementLockClient = await pool.connect();

            for (const lockKey of settlementLockKeys) {
                await settlementLockClient.query(
                    "SELECT pg_advisory_lock(hashtextextended($1, 0))",
                    [lockKey]
                );

                settlementLocksAcquired.push(lockKey);
            }

            const lockedPaymentResult = await settlementLockClient.query(
                `
                SELECT *
                FROM payments
                WHERE id = $1
                  AND payment_provider = 'mtn_momo'
                  AND provider_payment_id = $2
                LIMIT 1
                `,
                [payment.id, referenceId]
            );

            if (lockedPaymentResult.rows.length !== 1) {
                return res.status(404).json({
                    error: "Payment reference not found."
                });
            }

            payment = lockedPaymentResult.rows[0];
        }

        const accessToken = await getMtnAccessToken();

        const mtnResponse = await fetch(
            `${MTN_BASE_URL}/collection/v1_0/requesttopay/${referenceId}`,
            {
                method: "GET",
                signal: AbortSignal.timeout(MTN_REQUEST_TIMEOUT_MS),
                headers: {
                    "Authorization": `Bearer ${accessToken}`,
                    "X-Target-Environment": MTN_TARGET_ENVIRONMENT,
                    "Ocp-Apim-Subscription-Key": MTN_SUBSCRIPTION_KEY
                }
            }
        );

        if (!mtnResponse.ok) {
            await logMtnProviderError(
                "MTN callback status verification failed.",
                mtnResponse
            );

            return res.status(503).json({
                error: "MTN payment status could not be verified."
            });
        }

        const mtnData = await mtnResponse.json();
        const mtnStatus = String(mtnData.status || "").toUpperCase();

        // Sandbox uses EUR while patient payment records remain GHS.
        // Never settle sandbox transactions.
        if (MTN_IS_SANDBOX && !MTN_SANDBOX_SETTLEMENT_ENABLED) {
            console.log("MTN sandbox callback verified; settlement skipped.", {
                paymentId: payment.id,
                providerStatus: mtnStatus
            });

            return res.status(200).json({
                received: true,
                verified: true,
                settled: false,
                environment: "sandbox",
                status: mtnStatus
            });
        }

        if (!["SUCCESSFUL", "FAILED", "PENDING"].includes(mtnStatus)) {
            console.error("MTN callback returned an unsupported status.", {
                paymentId: payment.id,
                providerStatus: mtnStatus
            });

            return res.status(503).json({
                error: "MTN returned an unsupported payment status."
            });
        }

        if (String(payment.currency || "").toUpperCase() !== "GHS" ||
            String(mtnData.currency || "").toUpperCase() !== MTN_REQUEST_CURRENCY) {
            return res.status(409).json({
                error: "MTN payment currency verification failed."
            });
        }

        const paymentAmount = Number(payment.amount);
        const providerAmount = Number(mtnData.amount);

        if (!Number.isFinite(paymentAmount) ||
            !Number.isFinite(providerAmount) ||
            Math.abs(paymentAmount - providerAmount) > 0.000001) {
            return res.status(409).json({
                error: "MTN payment amount verification failed."
            });
        }

        // A pending provider transaction must not change payment state.
        if (mtnStatus === "PENDING") {
            return res.status(200).json({
                received: true,
                verified: true,
                settled: false,
                status: "PENDING"
            });
        }

        const newPaymentStatus =
            mtnStatus === "SUCCESSFUL" ? "Paid" : "Failed";

        const transactionId = mtnData.financialTransactionId
            ? String(mtnData.financialTransactionId)
            : null;

        const client = await pool.connect();
        let settledPayment;
        let discardClient = false;

        try {
            await client.query("BEGIN");

            if (mtnStatus === "SUCCESSFUL") {
                const conflictingPaymentResult = await client.query(
                    `
                    SELECT id, status
                    FROM payments
                    WHERE patient_id = $1
                      AND id <> $2
                      AND status IN ('Pending', 'Paid')
                      AND (
                        ($3::bigint IS NOT NULL AND appointment_id = $3)
                        OR
                        ($4::bigint IS NOT NULL AND consultation_id = $4)
                      )
                    ORDER BY created_at DESC, id DESC
                    LIMIT 1
                    `,
                    [
                        payment.patient_id,
                        payment.id,
                        payment.appointment_id || null,
                        payment.consultation_id || null
                    ]
                );

                if (conflictingPaymentResult.rows.length > 0) {
                    const conflictingPayment = conflictingPaymentResult.rows[0];

                    await client.query("ROLLBACK");

                    console.error("MTN successful callback requires payment reconciliation.", {
                        paymentId: payment.id,
                        conflictingPaymentId: conflictingPayment.id,
                        conflictingPaymentStatus: conflictingPayment.status,
                        patientId: payment.patient_id
                    });

                    return res.status(409).json({
                        error: "Another payment attempt is pending or already paid. This MTN result requires reconciliation.",
                        reconciliation_required: true
                    });
                }
            }

            const settlementResult = await client.query(
                `
                UPDATE payments
                SET status = CASE
                    WHEN status = 'Paid' THEN 'Paid'
                    WHEN status = 'Failed' AND $1::varchar = 'Pending'
                        THEN 'Failed'
                    ELSE $1::varchar
                END,
                transaction_id = CASE
                    WHEN $2::boolean THEN COALESCE(NULLIF(BTRIM(transaction_id), ''), NULLIF(BTRIM($3::varchar), ''))
                    ELSE transaction_id
                END,
                paid_at = CASE
                    WHEN status = 'Paid' OR $1::varchar = 'Paid'
                        THEN COALESCE(paid_at, CURRENT_TIMESTAMP)
                    ELSE paid_at
                END,
                updated_at = CURRENT_TIMESTAMP
                WHERE id = $4::integer
                  AND payment_provider = 'mtn_momo'
                  AND provider_payment_id = $5
                  AND (NOT $2::boolean OR NULLIF(BTRIM($3::varchar), '') IS NULL
                   OR NULLIF(BTRIM(transaction_id), '') IS NULL
                   OR BTRIM(transaction_id) = BTRIM($3::varchar))
                RETURNING *
                `,
                [
                    newPaymentStatus,
                    mtnStatus === "SUCCESSFUL",
                    transactionId,
                    payment.id,
                    referenceId
                ]
            );

            if (settlementResult.rows.length !== 1) {
                await client.query("ROLLBACK");
                return res.status(409).json({
                    error: "Payment settlement could not be confirmed."
                });
            }

            settledPayment = settlementResult.rows[0];

            if (settledPayment.status === "Paid") {
                await client.query(
                    `
                    UPDATE appointment_payment_links
                    SET used_at = COALESCE(used_at, CURRENT_TIMESTAMP)
                    WHERE payment_id = $1
                      AND patient_id = $2
                      AND appointment_id = $3
                    `,
                    [
                        settledPayment.id,
                        settledPayment.patient_id,
                        settledPayment.appointment_id
                    ]
                );

                const patientResult = await client.query(
                    `
                    SELECT email
                    FROM patients
                    WHERE id = $1
                    LIMIT 1
                    `,
                    [settledPayment.patient_id]
                );

                const recipientEmail = String(
                    patientResult.rows[0]?.email || ""
                ).trim();

                if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
                    await client.query(
                        `
                        INSERT INTO appointment_payment_notifications
                            (
                                appointment_id,
                                payment_id,
                                notification_type,
                                recipient_email,
                                status
                            )
                        VALUES ($1, $2, 'Receipt', $3, 'Pending')
                        ON CONFLICT (payment_id, notification_type)
                        DO NOTHING
                        `,
                        [
                            settledPayment.appointment_id,
                            settledPayment.id,
                            recipientEmail
                        ]
                    );
                }
            }

            await client.query("COMMIT");
        } catch (settlementError) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                discardClient = true;
                console.error(
                    "MTN callback rollback failed:",
                    rollbackError.message
                );
            }
            throw settlementError;
        } finally {
            client.release(discardClient);
        }

        console.log("MTN callback settlement processed.", {
            paymentId: settledPayment.id,
            paymentStatus: settledPayment.status
        });

        return res.status(200).json({
            received: true,
            verified: true,
            settled: true,
            status: settledPayment.status
        });

    } catch (error) {
        console.error(
            "MTN callback processing error:",
            error.message
        );

        return res.status(503).json({
            error: "MTN callback could not be processed."
        });
    } finally {
        if (settlementLockClient) {
            let unlockFailed = false;

            for (const lockKey of settlementLocksAcquired.reverse()) {
                try {
                    const unlockResult = await settlementLockClient.query(
                        "SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked",
                        [lockKey]
                    );

                    if (unlockResult.rows[0]?.unlocked !== true) {
                        unlockFailed = true;
                        console.error(
                            "MTN callback advisory lock was not released:",
                            lockKey
                        );
                    }
                } catch (unlockError) {
                    unlockFailed = true;
                    console.error(
                        "MTN callback advisory lock cleanup failed:",
                        unlockError.message
                    );
                    break;
                }
            }

            settlementLockClient.release(
                unlockFailed
                    ? new Error("MTN callback advisory lock cleanup failed.")
                    : undefined
            );
        }
    }
};

app.post("/api/payments/mtn/callback/:referenceId/:callbackHash", handleMtnCallback);
app.put("/api/payments/mtn/callback/:referenceId/:callbackHash", handleMtnCallback);

// GUEST PAYMENT - CREATE STRIPE CHECKOUT
// ==========================================
app.post("/api/guest-payments/:token/stripe-checkout", async (req, res) => {
    try {
        const token = String(req.params.token || "").trim();

        if (!/^[a-f0-9]{64}$/i.test(token)) {
            return res.status(400).json({ error: "Invalid payment link." });
        }

        const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

        const result = await pool.query(
            `
            SELECT
                l.id AS link_id,
                p.id AS payment_id,
                p.patient_id,
                p.appointment_id,
                p.consultation_id,
                p.amount,
                p.currency,
                p.payment_provider,
                p.status,
                p.provider_payment_id,
                pt.email,
                pt.country_of_residence
            FROM appointment_payment_links l
            JOIN payments p
              ON p.id = l.payment_id
             AND p.patient_id = l.patient_id
             AND p.appointment_id = l.appointment_id
            JOIN appointments a
              ON a.id = l.appointment_id
             AND a.patient_id = l.patient_id
            JOIN patients pt
              ON pt.id = l.patient_id
            WHERE l.token_hash = $1
              AND l.used_at IS NULL
              AND l.expires_at > CURRENT_TIMESTAMP
            LIMIT 1
            `,
            [tokenHash]
        );

        if (result.rows.length !== 1) {
            return res.status(404).json({
                error: "This payment link is invalid, expired or already used."
            });
        }

        const payment = result.rows[0];

        if (
            payment.payment_provider !== "stripe" ||
            payment.status !== "Pending" ||
            String(payment.currency || "").toUpperCase() !== "CAD" ||
            Number(payment.amount) !== 100
        ) {
            return res.status(409).json({
                error: "This payment is not eligible for Stripe checkout."
            });
        }

        const country = normalizeCountryOfResidence(
            String(payment.country_of_residence || "")
        );

        if (!country || country === "Ghana") {
            return res.status(400).json({
                error: "This payment link is not eligible for Stripe. Please contact support."
            });
        }

        const email = String(payment.email || "").trim().toLowerCase();

        if (!isValidSecurityEmail(email)) {
            return res.status(400).json({
                error: "A valid patient email address is required before payment."
            });
        }

        const frontendBaseUrl = String(
            process.env.FRANTETT_FRONTEND_URL || "https://10.0.0.63:3000"
        ).replace(/\/+$/, "");

        if (payment.provider_payment_id) {
            const existingSession = await stripe.checkout.sessions.retrieve(
                payment.provider_payment_id
            );

            const metadataMatches =
                existingSession.metadata?.payment_id === String(payment.payment_id) &&
                existingSession.metadata?.patient_id === String(payment.patient_id) &&
                existingSession.metadata?.appointment_id === String(payment.appointment_id ?? "") &&
                existingSession.metadata?.consultation_id === String(payment.consultation_id ?? "");

            if (
                metadataMatches &&
                existingSession.mode === "payment" &&
                existingSession.status === "open" &&
                existingSession.url
            ) {
                return res.json({
                    payment_id: payment.payment_id,
                    session_id: existingSession.id,
                    checkout_url: existingSession.url
                });
            }

            return res.status(409).json({
                error: "An existing Stripe checkout session is no longer available. Please contact support before retrying."
            });
        }

        const session = await stripe.checkout.sessions.create(
            {
                mode: "payment",
                customer_email: email,
                line_items: [
                    {
                        price_data: {
                            currency: "cad",
                            product_data: {
                                name: "FranTett Healthcare Payment"
                            },
                            unit_amount: 10000
                        },
                        quantity: 1
                    }
                ],
                metadata: {
                    payment_id: String(payment.payment_id),
                    patient_id: String(payment.patient_id),
                    appointment_id: String(payment.appointment_id ?? ""),
                    consultation_id: String(payment.consultation_id ?? "")
                },
                success_url:
                    `${frontendBaseUrl}/guest-payment-success.html?token=${encodeURIComponent(token)}&session_id={CHECKOUT_SESSION_ID}`,
                cancel_url:
                    `${frontendBaseUrl}/guest-payment.html?token=${encodeURIComponent(token)}&cancelled=1`
            },
            {
                idempotencyKey: `frantett-guest-stripe-payment-${payment.payment_id}`
            }
        );

        const referenceUpdate = await pool.query(
            `
            UPDATE payments
            SET provider_payment_id = $1,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $2
              AND payment_provider = 'stripe'
              AND status = 'Pending'
              AND provider_payment_id IS NULL
            `,
            [session.id, payment.payment_id]
        );

        if (referenceUpdate.rowCount !== 1) {
            console.error(
                "Guest Stripe session created but payment reference was not saved:",
                payment.payment_id
            );

            return res.status(409).json({
                error: "Checkout was created but could not be linked to the payment. Please contact support before retrying."
            });
        }

        return res.status(201).json({
            payment_id: payment.payment_id,
            session_id: session.id,
            checkout_url: session.url
        });

    } catch (error) {
        console.error("Guest Stripe Checkout error:", error.message);

        return res.status(500).json({
            error: "Unable to create Stripe checkout."
        });
    }
});

// ==========================================
// GUEST PAYMENT - VERIFY STRIPE STATUS
// ==========================================
app.get("/api/guest-payments/:token/stripe-status", async (req, res) => {
    try {
        const token = String(req.params.token || "").trim();
        const sessionId = String(req.query.session_id || "").trim();

        if (!/^[a-f0-9]{64}$/i.test(token)) {
            return res.status(400).json({ error: "Invalid payment link." });
        }

        if (!sessionId || sessionId.length > 255) {
            return res.status(400).json({
                error: "A valid Stripe session ID is required."
            });
        }

        const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

        const result = await pool.query(
            `
            SELECT
                l.id AS link_id,
                p.id AS payment_id,
                p.patient_id,
                p.appointment_id,
                p.consultation_id,
                p.amount,
                p.currency,
                p.status,
                p.payment_provider,
                p.provider_payment_id,
                pt.email
            FROM appointment_payment_links l
            JOIN payments p
              ON p.id = l.payment_id
             AND p.patient_id = l.patient_id
             AND p.appointment_id = l.appointment_id
            JOIN appointments a
              ON a.id = l.appointment_id
             AND a.patient_id = l.patient_id
            JOIN patients pt
              ON pt.id = l.patient_id
            WHERE l.token_hash = $1
              AND (
                    p.status = 'Paid'
                    OR (
                        l.used_at IS NULL
                        AND l.expires_at > CURRENT_TIMESTAMP
                    )
              )
            LIMIT 1
            `,
            [tokenHash]
        );

        if (result.rows.length !== 1) {
            return res.status(404).json({
                error: "This payment link is invalid, expired or unavailable."
            });
        }

        const payment = result.rows[0];

        if (
            payment.payment_provider !== "stripe" ||
            String(payment.currency || "").toUpperCase() !== "CAD" ||
            Number(payment.amount) !== 100
        ) {
            return res.status(409).json({
                error: "This payment is not eligible for Stripe verification."
            });
        }

        if (
            payment.provider_payment_id &&
            payment.provider_payment_id !== sessionId
        ) {
            return res.status(404).json({
                error: "Stripe payment session not found."
            });
        }

        const session = await stripe.checkout.sessions.retrieve(sessionId);
        const metadata = session.metadata || {};

        const metadataMatches =
            session.id === sessionId &&
            session.mode === "payment" &&
            metadata.payment_id === String(payment.payment_id) &&
            metadata.patient_id === String(payment.patient_id) &&
            metadata.appointment_id === String(payment.appointment_id ?? "") &&
            metadata.consultation_id === String(payment.consultation_id ?? "");

        const expectedAmountMinor = Math.round(Number(payment.amount) * 100);
        const sessionCurrency = String(session.currency || "").toUpperCase();

        if (
            !metadataMatches ||
            !Number.isSafeInteger(expectedAmountMinor) ||
            session.amount_total !== expectedAmountMinor ||
            sessionCurrency !== String(payment.currency).toUpperCase()
        ) {
            return res.status(404).json({
                error: "Stripe payment session could not be verified."
            });
        }

        const isPaid = session.payment_status === "paid";
        const paymentIntentId =
            typeof session.payment_intent === "string"
                ? session.payment_intent
                : session.payment_intent?.id || null;

        const updateResult = await pool.query(
            `
            UPDATE payments
            SET
                provider_payment_id = $1,
                status = CASE
                    WHEN $2::boolean THEN 'Paid'
                    ELSE status
                END,
                transaction_id = CASE
                    WHEN $2::boolean THEN COALESCE($3, transaction_id)
                    ELSE transaction_id
                END,
                paid_at = CASE
                    WHEN $2::boolean THEN COALESCE(paid_at, CURRENT_TIMESTAMP)
                    ELSE paid_at
                END,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $4
              AND payment_provider = 'stripe'
              AND patient_id = $5
              AND appointment_id IS NOT DISTINCT FROM $6
              AND consultation_id IS NOT DISTINCT FROM $7
              AND amount = $8
              AND UPPER(currency) = UPPER($9)
              AND (
                    provider_payment_id IS NULL
                    OR provider_payment_id = $1
              )
              AND status IN ('Pending', 'Failed', 'Paid')
            RETURNING id, status
            `,
            [
                session.id,
                isPaid,
                paymentIntentId,
                payment.payment_id,
                payment.patient_id,
                payment.appointment_id,
                payment.consultation_id,
                payment.amount,
                payment.currency
            ]
        );

        if (updateResult.rows.length !== 1) {
            return res.status(409).json({
                error: "Payment changed during verification. Please check again."
            });
        }

        const verifiedPayment = updateResult.rows[0];

        if (verifiedPayment.status === "Paid") {
            try {
                const guestLinkResult = await pool.query(
                    `
                    UPDATE appointment_payment_links
                    SET used_at = COALESCE(used_at, CURRENT_TIMESTAMP),
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = $1
                      AND payment_id = $2
                      AND appointment_id = $3
                      AND patient_id = $4
                    RETURNING id
                    `,
                    [
                        payment.link_id,
                        payment.payment_id,
                        payment.appointment_id,
                        payment.patient_id
                    ]
                );

                if (guestLinkResult.rows.length > 0) {
                    const receiptEmail = String(payment.email || "")
                        .trim()
                        .toLowerCase();

                    if (isValidSecurityEmail(receiptEmail)) {
                        await pool.query(
                            `
                            INSERT INTO appointment_payment_notifications
                                (appointment_id, payment_id, notification_type, recipient_email, status)
                            VALUES ($1, $2, 'Receipt', $3, 'Pending')
                            ON CONFLICT (payment_id, notification_type) DO NOTHING
                            `,
                            [
                                payment.appointment_id,
                                payment.payment_id,
                                receiptEmail
                            ]
                        );
                    } else {
                        console.error(
                            "Guest Stripe receipt not queued: invalid patient email for payment:",
                            payment.payment_id
                        );
                    }
                }
            } catch (notificationError) {
                console.error(
                    "Guest Stripe receipt queueing error:",
                    payment.payment_id,
                    notificationError.message
                );
            }
        }

        return res.json({
            payment_id: verifiedPayment.id,
            status: verifiedPayment.status,
            is_matching_patient: await isMatchingPatientSession(req, payment.patient_id)
        });

    } catch (error) {
        console.error("Guest Stripe status verification error:", error.message);

        return res.status(500).json({
            error: "Unable to verify guest Stripe payment."
        });
    }
});

/* RESUME EXISTING REGISTERED-PATIENT STRIPE PAYMENT */
app.post(
    "/api/payments/stripe/resume/:id",
    authenticateToken,
    requirePaymentPatientAccess,
    async (req, res) => {
        try {
            const rawPaymentId = String(req.params.id || "").trim();

            if (!/^\d+$/.test(rawPaymentId)) {
                return res.status(400).json({
                    error: "Invalid payment ID."
                });
            }

            const paymentId = Number(rawPaymentId);
            const patientId = Number(req.authorizedPatientId);

            if (
                !Number.isSafeInteger(paymentId) ||
                paymentId <= 0 ||
                !Number.isSafeInteger(patientId) ||
                patientId <= 0
            ) {
                return res.status(400).json({
                    error: "Invalid payment or patient ID."
                });
            }

            const paymentResult = await pool.query(
                `
                SELECT
                    p.id,
                    p.patient_id,
                    p.appointment_id,
                    p.consultation_id,
                    p.amount,
                    p.currency,
                    p.status,
                    p.payment_provider,
                    p.provider_payment_id,
                    a.status AS appointment_status,
                    pt.email,
                    pt.country_of_residence
                FROM payments p
                INNER JOIN appointments a
                    ON a.id = p.appointment_id
                   AND a.patient_id = p.patient_id
                INNER JOIN patients pt
                    ON pt.id = p.patient_id
                WHERE p.id = $1
                  AND p.patient_id = $2
                LIMIT 1
                `,
                [paymentId, patientId]
            );

            if (paymentResult.rows.length !== 1) {
                return res.status(404).json({
                    error: "Payment not found for this patient."
                });
            }

            const payment = paymentResult.rows[0];

            if (
                String(payment.payment_provider || "").toLowerCase() !== "stripe" ||
                String(payment.currency || "").toLowerCase() !== "cad"
            ) {
                return res.status(400).json({
                    error: "This payment is not an eligible Stripe CAD payment."
                });
            }

            if (
                String(payment.appointment_status || "").toLowerCase() === "cancelled"
            ) {
                return res.status(409).json({
                    error: "Payment cannot be resumed for a cancelled appointment."
                });
            }

            if (String(payment.status || "").toLowerCase() !== "pending") {
                return res.status(409).json({
                    error: "Only Pending payments can be resumed.",
                    status: payment.status
                });
            }

            const amountNumber = Number(payment.amount);
            const expectedAmountMinor = Math.round(amountNumber * 100);

            if (
                !Number.isFinite(amountNumber) ||
                amountNumber <= 0 ||
                !Number.isSafeInteger(expectedAmountMinor) ||
                Math.abs(amountNumber * 100 - expectedAmountMinor) > 0.000001
            ) {
                return res.status(400).json({
                    error: "The stored payment amount is invalid."
                });
            }

            const canonicalCountry =
                normalizeCountryOfResidence(payment.country_of_residence);

            if (!canonicalCountry) {
                return res.status(400).json({
                    error: "The saved country of residence is not recognized. Please correct your patient profile."
                });
            }

            if (canonicalCountry === "Ghana") {
                return res.status(400).json({
                    error: "Patients residing in Ghana must pay using MTN MoMo in GHS."
                });
            }

            if (!isValidSecurityEmail(payment.email)) {
                return res.status(400).json({
                    error: "A valid email address is required. Please update your patient profile."
                });
            }

            const expectedMetadata = {
                payment_id: String(payment.id),
                patient_id: String(payment.patient_id),
                appointment_id: String(payment.appointment_id ?? ""),
                consultation_id: String(payment.consultation_id ?? "")
            };

            const verifyStripeSession = (
                session,
                requireAmountTotal = true
            ) => {
                const metadata = session.metadata || {};

                const metadataMatches =
                    session.id &&
                    session.mode === "payment" &&
                    metadata.payment_id === expectedMetadata.payment_id &&
                    metadata.patient_id === expectedMetadata.patient_id &&
                    metadata.appointment_id === expectedMetadata.appointment_id &&
                    metadata.consultation_id === expectedMetadata.consultation_id;

                const sessionCurrency =
                    String(session.currency || "").toLowerCase();

                const amountMatches =
                    !requireAmountTotal ||
                    (
                        Number.isSafeInteger(session.amount_total) &&
                        session.amount_total === expectedAmountMinor
                    );

                return Boolean(
                    metadataMatches &&
                    amountMatches &&
                    sessionCurrency === "cad"
                );
            };

            const existingSessionId =
                String(payment.provider_payment_id || "").trim();

            if (existingSessionId) {
                let existingSession;

                try {
                    existingSession =
                        await stripe.checkout.sessions.retrieve(existingSessionId);
                } catch (retrieveError) {
                    console.error(
                        "Existing registered Stripe session retrieval failed:",
                        payment.id,
                        retrieveError.message
                    );

                    return res.status(409).json({
                        error: "The existing Stripe session could not be retrieved. Contact support before attempting another payment."
                    });
                }

                if (
                    existingSession.id !== existingSessionId ||
                    !verifyStripeSession(existingSession)
                ) {
                    return res.status(409).json({
                        error: "The existing Stripe session could not be verified. Contact support before attempting another payment."
                    });
                }

                if (existingSession.payment_status === "paid") {
                    return res.json({
                        payment_id: payment.id,
                        session_id: existingSession.id,
                        status: "Paid",
                        already_paid: true
                    });
                }

                if (
                    existingSession.status === "open" &&
                    typeof existingSession.url === "string" &&
                    existingSession.url
                ) {
                    return res.json({
                        payment_id: payment.id,
                        session_id: existingSession.id,
                        status: "Pending",
                        checkout_url: existingSession.url,
                        existing_session: true
                    });
                }

                return res.status(409).json({
                    error: "The existing Stripe checkout session is no longer payable. Contact support before attempting another payment."
                });
            }

            const frontendBaseUrl = String(
                process.env.FRANTETT_FRONTEND_URL || "https://10.0.0.63:3000"
            ).replace(/\/+$/, "");

            const session = await stripe.checkout.sessions.create(
                {
                    mode: "payment",
                    customer_email: payment.email,
                    line_items: [
                        {
                            price_data: {
                                currency: "cad",
                                product_data: {
                                    name: "FranTett Healthcare Payment"
                                },
                                unit_amount: expectedAmountMinor
                            },
                            quantity: 1
                        }
                    ],
                    metadata: expectedMetadata,
                    success_url:
                        `${frontendBaseUrl}/payment-success.html?payment_id=${payment.id}&session_id={CHECKOUT_SESSION_ID}`,
                    cancel_url:
                        `${frontendBaseUrl}/payment-cancel.html`
                },
                {
                    idempotencyKey:
                        `frantett-registered-stripe-payment-${payment.id}`
                }
            );

            if (
                !session.id ||
                !verifyStripeSession(session, false) ||
                typeof session.url !== "string" ||
                !session.url
            ) {
                console.error(
                    "New registered Stripe session failed verification:",
                    payment.id
                );

                return res.status(500).json({
                    error: "Stripe created a session that could not be verified. Contact support before retrying."
                });
            }

            const referenceUpdate = await pool.query(
                `
                UPDATE payments
                SET
                    provider_payment_id = $1,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $2
                  AND patient_id = $3
                  AND payment_provider = 'stripe'
                  AND UPPER(currency) = 'CAD'
                  AND status = 'Pending'
                  AND (
                      provider_payment_id IS NULL
                      OR BTRIM(provider_payment_id) = ''
                  )
                RETURNING id
                `,
                [
                    session.id,
                    payment.id,
                    patientId
                ]
            );

            if (referenceUpdate.rowCount !== 1) {
                const latestResult = await pool.query(
                    `
                    SELECT
                        provider_payment_id,
                        status,
                        payment_provider,
                        currency
                    FROM payments
                    WHERE id = $1
                      AND patient_id = $2
                    LIMIT 1
                    `,
                    [payment.id, patientId]
                );

                const latest = latestResult.rows[0];

                if (
                    latest &&
                    latest.provider_payment_id === session.id &&
                    String(latest.status).toLowerCase() === "pending" &&
                    String(latest.payment_provider).toLowerCase() === "stripe" &&
                    String(latest.currency).toLowerCase() === "cad"
                ) {
                    return res.json({
                        payment_id: payment.id,
                        session_id: session.id,
                        status: "Pending",
                        checkout_url: session.url,
                        existing_session: true
                    });
                }

                return res.status(409).json({
                    error: "The payment changed while checkout was being prepared. Check payment status before retrying."
                });
            }

            return res.status(201).json({
                payment_id: payment.id,
                session_id: session.id,
                status: "Pending",
                checkout_url: session.url,
                existing_session: false
            });

        } catch (error) {
            console.error(
                "Registered Stripe payment resume error:",
                error.message
            );

            return res.status(500).json({
                error: "Unable to resume this Stripe payment. Check payment status before retrying."
            });
        }
    }
);
/* CREATE STRIPE CHECKOUT SESSION */
app.post(
    "/api/payments/stripe/create-checkout-session",
    authenticateToken,
    requirePaymentPatientAccess,
    async (req, res) => {
        let stripePaymentId = null;
        let stripeSessionCreated = false;
        try {
            const {
                patient_id,
                appointment_id,
                consultation_id,
                amount,
                currency = "cad",
                description = "FranTett Healthcare payment"
            } = req.body;

            if (!patient_id) { return res.status(400).json({ error: "patient_id is required." }); }

            const paymentReferencesValid =
                await requirePaymentReferenceIntegrity(
                    req,
                    res,
                    patient_id,
                    appointment_id,
                    consultation_id
                );

            if (!paymentReferencesValid) {
                return;
            }
            const numericAmount = 100; const paymentCurrency = "cad";

            const patientResult = await pool.query(
                `
                SELECT id, first_name, last_name, email, country_of_residence FROM patients
                WHERE id = $1
                `,
                [patient_id]
            );

            if (patientResult.rows.length === 0) {
                return res.status(404).json({
                    error: "Patient not found."
                });
            }

            const patient = patientResult.rows[0];
            const savedCountry = String(patient.country_of_residence || "").trim();

            if (!savedCountry) {
                return res.status(400).json({
                    error: "Country of residence is missing. Please update your patient profile before payment."
                });
            }

            const canonicalCountry =
                normalizeCountryOfResidence(savedCountry);

            if (!canonicalCountry) {
                return res.status(400).json({
                    error: "The saved country of residence is not recognized. Please correct your patient profile before payment."
                });
            }

            if (canonicalCountry === "Ghana") {
                return res.status(400).json({
                    error: "Patients residing in Ghana must pay using MTN MoMo in GHS."
                });
            }

            const paymentCreation = await createPaymentWithoutDuplicate([
                patient_id,
                appointment_id || null,
                consultation_id || null,
                numericAmount.toFixed(2),
                paymentCurrency.toUpperCase(),
                "card",
                "stripe",
                "Pending",
                description
            ]);

            if (paymentCreation.duplicate) {
                return res.status(409).json({
                    error: "A Pending or Paid payment already exists for this appointment or consultation.",
                    existing_payment_id: paymentCreation.existingPayment.id,
                    existing_payment_status: paymentCreation.existingPayment.status
                });
            }

            const payment = paymentCreation.payment;
            stripePaymentId = payment.id;

            const frontendBaseUrl = String(
                process.env.FRANTETT_FRONTEND_URL || "https://10.0.0.63:3000"
            ).replace(/\/+$/, "");

            const session = await stripe.checkout.sessions.create({
                mode: "payment",
                customer_email: patient.email || undefined,
                line_items: [
                    {
                        price_data: {
                            currency: paymentCurrency,
                            product_data: {
                                name: "FranTett Healthcare Payment"
                            },
                            unit_amount: Math.round(numericAmount * 100)
                        },
                        quantity: 1
                    }
                ],
                metadata: {
                    payment_id: String(payment.id),
                    patient_id: String(patient_id),
                    appointment_id: appointment_id
                        ? String(appointment_id)
                        : "",
                    consultation_id: consultation_id
                        ? String(consultation_id)
                        : ""
                },
                success_url:
                    `${frontendBaseUrl}/payment-success.html?payment_id=${payment.id}&session_id={CHECKOUT_SESSION_ID}`,
                cancel_url:
                    `${frontendBaseUrl}/payment-cancel.html`
            });

            stripeSessionCreated = true;

            const referenceUpdate = await pool.query(
                `
                UPDATE payments
                SET
                    provider_payment_id = $1,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $2
                `,
                [session.id, payment.id]
            );
            if (referenceUpdate.rowCount !== 1) {
                throw new Error(
                    "Stripe Checkout was created, but its payment reference was not saved to exactly one payment record."
                );
            }


            res.status(201).json({
                payment_id: payment.id,
                session_id: session.id,
                checkout_url: session.url
            });

        } catch (error) {
            console.error("Create Stripe Checkout session error:", error);

            if (stripePaymentId !== null && !stripeSessionCreated) {
                await pool.query(
                    `
                    UPDATE payments
                    SET status = 'Failed',
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = $1
                      AND status = 'Pending'
                    `,
                    [stripePaymentId]
                ).catch(updateError => {
                    console.error(
                        "Unable to mark failed Stripe session payment:",
                        updateError
                    );
                });
            }

            return res.status(500).json({
                error: stripeSessionCreated
                    ? "Stripe Checkout was created, but its payment reference could not be saved. Contact support before retrying."
                    : "Failed to create Stripe Checkout session."
            });
        }
    }
);

/* ===========================
/* ==========================================
   /* ==========================================
   STRIPE WEBHOOK HANDLER
   ========================================== */

app.post(
    "/api/payments/stripe/webhook",
    async (req, res) => {

        const signature = req.headers["stripe-signature"];

        if (!process.env.STRIPE_WEBHOOK_SECRET) {
            console.error("STRIPE_WEBHOOK_SECRET is missing from .env");

            return res.status(500).json({
                error: "Stripe webhook secret is not configured."
            });
        }

        let event;

        try {
            event = stripe.webhooks.constructEvent(
                req.body,
                signature,
                process.env.STRIPE_WEBHOOK_SECRET
            );
        } catch (error) {
            console.error(
                "Stripe webhook signature verification failed:",
                error.message
            );

            return res.status(400).send(
                `Webhook Error: ${error.message}`
            );
        }

        try {

            if (
                event.type === "checkout.session.completed" ||
                event.type === "checkout.session.async_payment_succeeded" ||
                event.type === "checkout.session.async_payment_failed"
            ) {
                const session = event.data.object;
                const metadata = session.metadata || {};
                const rawPaymentId = metadata.payment_id;
                const paymentId = Number(rawPaymentId);

                // Invalid or missing internal payment ID: acknowledge,
                // but never update a database record.
                if (
                    typeof rawPaymentId !== "string" ||
                    rawPaymentId.trim() === "" ||
                    !Number.isSafeInteger(paymentId) ||
                    paymentId <= 0
                ) {
                    console.error(
                        "Stripe webhook has an invalid FranTett payment_id:",
                        session.id
                    );

                    return res.status(200).json({ received: true });
                }

                if (
                    typeof session.id !== "string" ||
                    session.id.trim() === "" ||
                    session.mode !== "payment"
                ) {
                    console.error(
                        "Stripe webhook has an invalid Checkout session:",
                        session.id
                    );

                    return res.status(200).json({ received: true });
                }

                // Only retrieve a payment explicitly created for Stripe.
                const paymentResult = await pool.query(
                    `
                    SELECT
                        id,
                        patient_id,
                        appointment_id,
                        consultation_id,
                        amount,
                        currency,
                        payment_provider,
                        status,
                        provider_payment_id
                    FROM payments
                    WHERE id = $1
                      AND payment_provider = 'stripe'
                    LIMIT 1
                    `,
                    [paymentId]
                );

                if (paymentResult.rows.length === 0) {
                    console.error(
                        "Stripe payment not found for payment_id:",
                        paymentId
                    );

                    return res.status(200).json({ received: true });
                }

                const payment = paymentResult.rows[0];

                // Validate every internal record reference against the
                // signed Checkout session metadata.
                const metadataMatches =
                    metadata.patient_id === String(payment.patient_id) &&
                    metadata.appointment_id ===
                        String(payment.appointment_id ?? "") &&
                    metadata.consultation_id ===
                        String(payment.consultation_id ?? "");

                if (!metadataMatches) {
                    console.error(
                        "Stripe webhook metadata mismatch for payment:",
                        paymentId
                    );

                    return res.status(200).json({ received: true });
                }

                const expectedAmountMinor = Math.round(
                    Number(payment.amount) * 100
                );

                const storedCurrency =
                    String(payment.currency || "").toUpperCase();

                const sessionCurrency =
                    String(session.currency || "").toUpperCase();

                if (
                    !Number.isFinite(Number(payment.amount)) ||
                    !Number.isSafeInteger(expectedAmountMinor) ||
                    !Number.isSafeInteger(session.amount_total) ||
                    session.amount_total !== expectedAmountMinor ||
                    storedCurrency === "" ||
                    sessionCurrency !== storedCurrency
                ) {
                    console.error(
                        "Stripe webhook amount or currency mismatch for payment:",
                        paymentId
                    );

                    return res.status(200).json({ received: true });
                }

                // If a session ID is already stored, it must match.
                // A NULL value is allowed for a webhook arriving before
                // the checkout route finishes saving the session ID.
                if (
                    payment.provider_payment_id &&
                    payment.provider_payment_id !== session.id
                ) {
                    console.error(
                        "Stripe Checkout session ID mismatch for payment:",
                        paymentId
                    );

                    return res.status(200).json({ received: true });
                }

                const paymentIntentId =
                    typeof session.payment_intent === "string"
                        ? session.payment_intent
                        : session.payment_intent?.id || null;

                let paymentStatus = null;

                if (
                    event.type === "checkout.session.async_payment_failed" &&
                    session.payment_status === "unpaid"
                ) {
                    paymentStatus = "Failed";
                } else if (
                    (
                        event.type === "checkout.session.completed" ||
                        event.type === "checkout.session.async_payment_succeeded"
                    ) &&
                    session.payment_status === "paid"
                ) {
                    paymentStatus = "Paid";
                } else {
                    console.log(
                        `Stripe payment ${paymentId} is not confirmed as paid; no status change made.`
                    );
                }

                if (paymentStatus) {
                    // Recheck the record identity and expected values in
                    // the UPDATE itself, so changes between SELECT and
                    // UPDATE cannot silently redirect this payment update.
                    // A previously Paid record cannot be downgraded.
                    const updateResult = await pool.query(
                        `
                        UPDATE payments
                        SET
                            status = $1,
                            transaction_id = COALESCE($2, transaction_id),
                            provider_payment_id = $3,
                            paid_at = CASE
                                WHEN $1 = 'Paid'
                                    THEN COALESCE(paid_at, CURRENT_TIMESTAMP)
                                ELSE paid_at
                            END,
                            updated_at = CURRENT_TIMESTAMP
                        WHERE id = $4
                          AND payment_provider = 'stripe'
                          AND patient_id = $7
                          AND appointment_id IS NOT DISTINCT FROM $8
                          AND consultation_id IS NOT DISTINCT FROM $9
                          AND amount = $5
                          AND UPPER(currency) = UPPER($6)
                          AND (
                              provider_payment_id IS NULL
                              OR provider_payment_id = $3
                          )
                          AND (
                              (status IN ('Pending', 'Failed') AND $1 IN ('Pending', 'Failed', 'Paid'))
                              OR (status = 'Paid' AND $1 = 'Paid')
                          )
                        RETURNING id, status
                        `,
                        [
                            paymentStatus,
                            paymentIntentId,
                            session.id,
                            paymentId,
                            payment.amount,
                            payment.currency,
                            payment.patient_id,
                            payment.appointment_id,
                            payment.consultation_id
                        ]
                    );

                    if (updateResult.rows.length === 0) {
                        console.error(
                            "Stripe payment update did not match the current payment record:",
                            paymentId
                        );
                    } else {
                        console.log(
                            `Stripe payment ${paymentId} processed as ${updateResult.rows[0].status}.`
                        );
                        if (updateResult.rows[0].status === "Paid") {
                            try {
                                const guestLinkResult = await pool.query(
                                    `
                                    UPDATE appointment_payment_links
                                    SET used_at = COALESCE(used_at, CURRENT_TIMESTAMP),
                                        updated_at = CURRENT_TIMESTAMP
                                    WHERE payment_id = $1
                                      AND appointment_id = $2
                                      AND patient_id = $3
                                    RETURNING appointment_id
                                    `,
                                    [paymentId, payment.appointment_id, payment.patient_id]
                                );

                                if (guestLinkResult.rows.length > 0) {
                                    const recipientResult = await pool.query(
                                        "SELECT email FROM patients WHERE id = $1 LIMIT 1",
                                        [payment.patient_id]
                                    );

                                    const receiptEmail = String(recipientResult.rows[0]?.email || "").trim().toLowerCase();

                                    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(receiptEmail)) {
                                        await pool.query(
                                            `
                                            INSERT INTO appointment_payment_notifications
                                                (appointment_id, payment_id, notification_type, recipient_email, status)
                                            VALUES ($1, $2, 'Receipt', $3, 'Pending')
                                            ON CONFLICT (payment_id, notification_type) DO NOTHING
                                            `,
                                            [payment.appointment_id, paymentId, receiptEmail]
                                        );
                                    } else {
                                        console.error("Guest receipt not queued: missing or invalid patient email for payment:", paymentId);
                                    }
                                }
                            } catch (notificationError) {
                                console.error("Guest receipt queueing error for payment:", paymentId, notificationError.message);
                            }
                        }
                    }
                }
            }

            return res.status(200).json({
                received: true
            });

        } catch (error) {

            console.error(
                "Stripe webhook processing error:",
                error
            );

            return res.status(500).json({
                error: "Failed to process Stripe webhook."
            });
        }
    }
);

/* ==========================================
   END PAYMENT API
   ========================================== */

const isProduction = process.env.NODE_ENV === "production";

const server = isProduction
    ? require("http").createServer(app)
    : https.createServer({
        key: fs.readFileSync("./frantett-lan-key.pem"),
        cert: fs.readFileSync("./frantett-lan.pem")
    }, app);

server.listen(
    PORT,
    "0.0.0.0",
    () => {

        console.log(
            isProduction
                ? `HTTP server running on port ${PORT} behind Render HTTPS`
                : `HTTPS server running on https://localhost:${PORT}`
        );

        // Process queued payment receipts immediately, then every 60 seconds.
        processAppointmentPaymentReceiptQueue().catch((error) => {
            console.error("Initial receipt worker run failed:", error.message);
        });

        const appointmentReceiptWorkerTimer = setInterval(() => {
            processAppointmentPaymentReceiptQueue().catch((error) => {
                console.error("Scheduled receipt worker run failed:", error.message);
            });
        }, 60 * 1000);

        appointmentReceiptWorkerTimer.unref();

    }
);


































