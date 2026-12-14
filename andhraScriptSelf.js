const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");
const axios = require("axios");

const OTP_API_HOST = "https://app-guardia-nonprod-dev-backend-h8ewcadzgeg9bhcr.southindia-01.azurewebsites.net";
const PHONE_NUMBER = "+919465434150";
// https://app-guardia-nonprod-dev-backend-h8ewcadzgeg9bhcr.southindia-01.azurewebsites.net/api/scraping/otp/
puppeteer.use(StealthPlugin());

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const sharp = require("sharp");

const { execSync, execFile } = require("child_process");
const tesseract = require("node-tesseract-ocr");
const { BlobServiceClient } = require("@azure/storage-blob");
const IMAGE_MAGICK_CMD = "magick";

const URL = "https://meebhoomi.ap.gov.in/";

// const district = "Krishna";
// const mandal = "PENAMALURU";
// const village = "PEDAPULIPAKA";
// const pattadarname = "Yalavarthi Srinivasa Rao (5003)";
// const khataNumber = "901";
// const surveyNumber = "20";
// const propertyId = "ABCSUIGIYUWG1271783827AHDV";
function validateConfig(request) {
    const {
        district,
        mandal,
        village,
        khataNumber,
        surveyNumber,
        pattadarname,
        docType,
        requestId
    } = request;

    // Common required fields
    const requiredFields = {
        district,
        mandal,
        village,
        docType,
        requestId
    };

    // Document-specific required fields
    if (docType === "ROR") {
        requiredFields.khataNumber = khataNumber;
    } else if (docType === "ADANGAL") {
        requiredFields.surveyNumber = surveyNumber;
    } else if (docType === "PATTADAR") {
        requiredFields.pattadarname = pattadarname;
    } else {
        throw new Error(`Invalid docType: ${docType}`);
    }

    for (const [field, value] of Object.entries(requiredFields)) {
        if (!value || !String(value).trim()) {
            throw new Error(`${field} field is required`);
        }
    }

    console.log("Configuration validated successfully.");
}

const LOG_FILE = path.join(__dirname, "execution.log");



// const OUTPUT_DIR = __dirname;
const OUTPUT_DIR = path.join(__dirname, "adangal-output");

if (!process.env.AZURE_STORAGE_CONNECTION_STRING) {
  throw new Error("AZURE_STORAGE_CONNECTION_STRING is missing");
}
console.log(
    "Storage connection string exists:",
    !!process.env.AZURE_STORAGE_CONNECTION_STRING
);
const blobServiceClient = BlobServiceClient.fromConnectionString(
    process.env.AZURE_STORAGE_CONNECTION_STRING,
);

const containerClient = blobServiceClient.getContainerClient("acr-container");

if (!fs.existsSync(OUTPUT_DIR)) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
}

async function uploadToBlob(buffer, fileName) {

    const blobClient =
        containerClient.getBlockBlobClient(fileName);

    await blobClient.uploadData(buffer, {

        blobHTTPHeaders: {
            blobContentType: "image/png"
        }

    });

    return blobClient.url;
}


function logMessage(message) {
    const timestamp = new Date().toLocaleString("en-IN");

    const logEntry = `[${timestamp}] ${message}`;

    console.log(logEntry);

    fs.appendFileSync(LOG_FILE, logEntry + "\n", "utf8");
}

if (!fs.existsSync(OUTPUT_DIR)) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
}


async function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function captureScreenshot(page, localName) {
    const screenshotBuffer = await page.screenshot({
        fullPage: true,
    });

    const localPath = path.join(OUTPUT_DIR, localName);

    await fs.promises.writeFile(localPath, screenshotBuffer);

    console.log("Screenshot saved locally:", localPath);

    return {
        localPath,
    };
}

async function getOTP() {
    try {
        console.log("[OTP] Waiting for OTP from Android app...");

        const response = await axios.get(
            `${OTP_API_HOST}/api/scraping/otp/${PHONE_NUMBER}`,
            {
                timeout: 15000,
                headers: {
                    Accept: "application/json"
                }
            }
        );

        if (!response.data?.otp) {
            throw new Error("OTP not found in API response");
        }

        console.log("[OTP] Received successfully.");

        return String(response.data.otp);

    } catch (error) {
        console.error(
            "[OTP] API Error:",
            error.response?.data || error.message
        );

        throw error;
    }
}

async function solveCaptcha(page, expectedLength = 5) {
    await page.waitForSelector("#CitcaptchaImg", {
        visible: true,
        timeout: 30000,
    });

    const captcha = await page.$("#CitcaptchaImg");

    const original = path.join(OUTPUT_DIR, "captcha.png");

    await captcha.screenshot({
        path: original,
    });

    const metadata = await sharp(original).metadata();

    const thresholds = [90, 110, 130, 150, 170, 190];

    const channels = ["R", "G", "B"];

    const psmModes = [7, 8];

    const lengthPattern = new RegExp(`^[A-Za-z0-9]{${expectedLength}}$`);

    // ---------- CHANGE 1: collect votes instead of returning first match ----------
    const votes = new Map();
    function addVote(candidate) {
        if (!lengthPattern.test(candidate)) return;
        votes.set(candidate, (votes.get(candidate) || 0) + 1);
    }

    for (const threshold of thresholds) {
        const resized = path.join(OUTPUT_DIR, `_captcha_${threshold}.png`);

        await sharp(original)
            .resize({
                width: metadata.width * 8,
                kernel: sharp.kernel.lanczos3,
            })
            .normalize()
            .sharpen()
            .toFile(resized);

        const thresholdPercent = Math.round((threshold / 255) * 100);

        for (const channel of channels) {
            const processed = path.join(
                OUTPUT_DIR,
                `_processed_${threshold}_${channel}.png`,
            );

            try {
                const command =
                    `${IMAGE_MAGICK_CMD} "${resized}" ` +
                    `-channel ${channel} ` +
                    `-separate ` +
                    `-auto-level ` +
                    `-contrast-stretch 0x5% ` +
                    `-threshold ${thresholdPercent}% ` +
                    `-morphology Close Octagon ` +
                    `-resize 800% ` +
                    `"${processed}"`;

                console.log("Executing:", command);

                execSync(command);
                console.log(
                    "Processed Exists:",
                    fs.existsSync(processed),
                    processed
                );
            } catch (e) {
                console.error("ImageMagick command failed");
                console.error(e.message);
                continue;
            }

            for (const psm of psmModes) {
                try {
                    const text = await Promise.race([
                        tesseract.recognize(processed, {
                            lang: "eng",
                            oem: 1,
                            psm,
                            tessedit_char_whitelist:
                                "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
                        }),

                        new Promise((_, reject) =>
                            setTimeout(() => reject(new Error("OCR Timeout")), 15000),
                        ),
                    ]);

                    const cleaned = text
                        .replace(/[^A-Za-z0-9]/g, "")
                        .trim();

                    console.log(
                        `OCR ${threshold} ${channel} PSM ${psm} = ${cleaned}`
                    );

                    // ---------- CHANGE 2: vote instead of returning ----------
                    addVote(cleaned);
                } catch (e) {
                    console.log(e.message);
                }
            }
        }
    }

    // ---------- CHANGE 3: if no candidates, bail ----------
    if (votes.size === 0) return "";

    // Sort candidates by vote count (descending)
    const ranked = [...votes.entries()].sort((a, b) => b[1] - a[1]);

    console.log("Vote ranking:", ranked);

    const topCandidate = ranked[0][0];

    // ---------- CHANGE 4: if top candidate is unanimous AND mixed-case, accept ----------
    const hasUpper = /[A-Z]/.test(topCandidate);
    const hasLower = /[a-z]/.test(topCandidate);
    const hasDigit = /[0-9]/.test(topCandidate);

    if (ranked[0][1] >= 3 && hasUpper && hasLower && hasDigit) {
        console.log(`Accepted by consensus: ${topCandidate}`);
        return topCandidate;
    }

    // ---------- CHANGE 5: otherwise verify case per-character using the
    // ORIGINAL image (not the morphology-closed ones, which destroy case) ----------
    const verified = await verifyCase(original, topCandidate, metadata);
    console.log(`Case-verified: ${verified}`);
    return verified;

    async function verifyCase(imagePath, candidate, meta) {
        const n = candidate.length;

        // ---------- 1. Binarize + denoise ----------
        const binBuf = await sharp(imagePath)
            .greyscale()
            .threshold(100)
            .raw()
            .toBuffer({ resolveWithObject: true });

        const W = binBuf.info.width;
        const H = binBuf.info.height;
        const data = binBuf.data;

        // ---------- 2. Vertical projection segmentation ----------
        const colInk = new Array(W).fill(0);
        for (let x = 0; x < W; x++) {
            let c = 0;
            for (let y = 0; y < H; y++) {
                if (data[y * W + x] < 128) c++;
            }
            colInk[x] = c;
        }

        const segments = [];
        let segStart = -1;
        for (let x = 0; x < W; x++) {
            if (colInk[x] > 0 && segStart === -1) segStart = x;
            else if (colInk[x] === 0 && segStart !== -1) {
                if (x - segStart >= 2) segments.push([segStart, x - 1]);
                segStart = -1;
            }
        }
        if (segStart !== -1) segments.push([segStart, W - 1]);

        console.log(
            `Segmentation: ${segments.length} glyph(s) found, expected ${n}`
        );

        if (segments.length !== n) {
            console.log(`Segmentation mismatch — trusting OCR: ${candidate}`);
            return candidate;
        }

        // ---------- 3. Measure ink height per segment ----------
        const heights = segments.map(([x0, x1]) => {
            let top = -1,
                bottom = -1;
            for (let y = 0; y < H; y++) {
                let rowHasInk = false;
                for (let x = x0; x <= x1; x++) {
                    if (data[y * W + x] < 128) {
                        rowHasInk = true;
                        break;
                    }
                }
                if (rowHasInk) {
                    if (top === -1) top = y;
                    bottom = y;
                }
            }
            return top === -1 ? 0 : (bottom - top + 1) / H;
        });

        const maxH = Math.max(...heights);
        const tallCutoff = maxH * 0.80;
        const shortCutoff = maxH * 0.70;

        console.log(
            `Heights: ${heights.map((h) => h.toFixed(3)).join(", ")} | max=${maxH.toFixed(
                3
            )} tall=${tallCutoff.toFixed(3)} short=${shortCutoff.toFixed(3)}`
        );

        // ---------- 4. Letter-shape knowledge ----------
        // Lowercase letters whose ink is LEGITIMATELY tall (ascenders/descenders).
        // For these, a tall measurement is NOT evidence of uppercase — it's just
        // the letter's normal shape. Never promote them based on height.
        const ASCENDER_DESCENDER_LOWER = new Set([
            "b", "d", "f", "h", "k", "l", "t", // ascenders
            "g", "j", "p", "q", "y", // descenders
        ]);

        // x-height-only lowercase letters. If one of these measures TALL, that's
        // real evidence Tesseract misread an uppercase as lowercase.
        const XHEIGHT_LOWER = new Set([
            "a", "c", "e", "m", "n", "o", "r", "s", "u", "v", "w", "x", "z",
        ]);

        // ---------- 5. Decide per char with shape-aware rules ----------
        const out = [];
        for (let i = 0; i < n; i++) {
            const ch = candidate[i];

            // Digits have no case — pass through
            if (/[0-9]/.test(ch)) {
                out.push(ch);
                continue;
            }

            const r = heights[i];
            if (r <= 0) {
                out.push(ch); // no measurement — trust OCR
                continue;
            }

            const isTall = r >= tallCutoff;
            const isShort = r < shortCutoff;
            const ocrIsUpper = /[A-Z]/.test(ch);
            const lower = ch.toLowerCase();
            const upper = ch.toUpperCase();

            let chosen = ch; // default: trust OCR

            if (!ocrIsUpper) {
                // OCR said lowercase.
                // Only override to uppercase if this letter is x-height-only
                // (no legitimate tall lowercase form) AND the glyph is clearly tall.
                if (XHEIGHT_LOWER.has(lower) && isTall) {
                    chosen = upper;
                }
                // If it's an ascender/descender lowercase (b d f h k l t g j p q y),
                // a tall ink measurement is EXPECTED — keep lowercase. No override.
                // If it's x-height and short → keep lowercase (agrees with OCR).
            } else {
                // OCR said uppercase.
                // Only override to lowercase if glyph is clearly short (x-height).
                // Uppercase letters are always tall, so a short measurement is
                // strong evidence OCR hallucinated uppercase.
                if (isShort) {
                    chosen = lower;
                }
                // If tall → keep uppercase (agrees with OCR).
            }

            console.log(
                `char[${i}] '${ch}' h=${r.toFixed(3)} tall=${isTall} short=${isShort} ` +
                `ocrUpper=${ocrIsUpper} class=${XHEIGHT_LOWER.has(lower)
                    ? "xheight"
                    : ASCENDER_DESCENDER_LOWER.has(lower)
                        ? "asc/desc"
                        : "other"
                } -> '${chosen}'`
            );
            out.push(chosen);
        }

        return out.join("");
    }

}

function waitForEnter(message) {
    return new Promise((resolve) => {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
        });

        rl.question(message, () => {
            rl.close();
            resolve();
        });
    });
}


async function waitForManualLogin(page) {
    const MAX_LOGIN_ATTEMPTS = 5;

    const mobileNumber = "9877772306";

    if (!/^\d{10}$/.test(mobileNumber)) {
        throw new Error(
            `Invalid mobile number.Expected exactly 10 digits, got: ${mobileNumber} `
        );
    }

    console.log(`
========================================
AUTOMATIC MOBILE LOGIN
========================================

Mobile Number : ${mobileNumber}

The script will:
1. Fill mobile number
2. Click Get OTP
3. Wait 5 seconds
4. Wait for you to enter OTP
5. Solve CAPTCHA automatically
6. Click Verify OTP

========================================
`);

    for (
        let attempt = 1;
        attempt <= MAX_LOGIN_ATTEMPTS;
        attempt++
    ) {
        console.log(`
========================================
LOGIN ATTEMPT ${attempt}/${MAX_LOGIN_ATTEMPTS}
========================================
`);

        // ==================================================
        // STEP 1: WAIT FOR MOBILE INPUT
        // ==================================================

        console.log("Waiting for mobile number field...");

        await page.waitForSelector("#txtMobileNumber", {
            visible: true,
            timeout: 15000
        });

        // ==================================================
        // STEP 2: FILL MOBILE NUMBER
        // ==================================================

        console.log("Filling mobile number...");

        await page.click("#txtMobileNumber", {
            clickCount: 3
        });

        await page.keyboard.press("Backspace");

        await page.type("#txtMobileNumber", mobileNumber, {
            delay: 50
        });

        console.log("Mobile number filled.");

        // ==================================================
        // STEP 3: CLICK GET OTP
        // ==================================================

        console.log("Finding Get OTP button...");

        const getOtpButton = await page.waitForSelector(
            "#btnGetOtp",
            {
                visible: true,
                timeout: 10000
            }
        );

        if (!getOtpButton) {
            throw new Error("Get OTP button not found.");
        }


        console.log("Clicking Get OTP...");

        await page.$eval("#btnGetOtp", button => {
            button.scrollIntoView({
                behavior: "instant",
                block: "center"
            });
        });

        await page.click("#btnGetOtp");

        console.log("Get OTP click action executed.");

        // ==================================================
        // STEP 4: WAIT EXACTLY 5 SECONDS
        // ==================================================

        console.log("[OTP] Waiting 10 seconds for SMS delivery...");

        await sleep(10000);

        console.log("[OTP] 10 seconds completed. Fetching OTP...");

        console.log(
            "Current URL:",
            page.url()
        );

        // ==================================================
        // STEP 5: CHECK WHETHER GET OTP FAILED
        // ==================================================

        const otpRequestResult = await page.evaluate(() => {
            const text = (
                document.body.innerText || ""
            ).toLowerCase();

            return {
                mobileMissing:
                    text.includes("mobile number is required") ||
                    text.includes("mobile number is missing"),

                invalidMobile:
                    text.includes("invalid mobile") ||
                    text.includes("invalid mobile number"),

                otpSent:
                    text.includes("otp sent") ||
                    text.includes("otp has been sent")
            };
        });

        if (otpRequestResult.mobileMissing) {
            console.log(`
========================================
❌ MOBILE NUMBER IS MISSING
========================================
`);

            if (attempt >= MAX_LOGIN_ATTEMPTS) {
                throw new Error(
                    "Mobile number is missing after maximum attempts."
                );
            }

            continue;
        }

        if (otpRequestResult.invalidMobile) {
            console.log(`
========================================
❌ INVALID MOBILE NUMBER
========================================
`);

            return false;
        }

        console.log(
            "Starting automatic CAPTCHA solving..."
        );

        // ==================================================
        // STEP 7: SOLVE CAPTCHA
        // ==================================================

        const captcha = await solveCaptcha(page, 6);

        console.log(
            "Login CAPTCHA OCR:",
            captcha
        );

        if (!captcha || captcha.length !== 6) {
            console.log(
                `❌ Invalid CAPTCHA OCR result: "${captcha}"`
            );

            if (attempt < MAX_LOGIN_ATTEMPTS) {
                console.log("🔄 Retrying...");
                await sleep(1500);
                continue;
            }

            throw new Error(
                `Could not extract valid CAPTCHA after ${MAX_LOGIN_ATTEMPTS} attempts.`
            );
        }

        console.log(
            "Filling Login CAPTCHA:",
            captcha
        );

        // ==================================================
        // STEP 8: FIND CAPTCHA INPUT
        // ==================================================

        const inputSelector = await page.evaluate(() => {
            const inputs = Array.from(
                document.querySelectorAll(
                    'input:not([type="hidden"]):not([type="button"]):not([type="submit"])'
                )
            );

            const visible = inputs.filter((input) => {
                const style = getComputedStyle(input);
                const rect = input.getBoundingClientRect();

                return (
                    style.display !== "none" &&
                    style.visibility !== "hidden" &&
                    rect.width > 0 &&
                    rect.height > 0
                );
            });

            const captchaInput = visible.find((input) => {
                const text = [
                    input.id,
                    input.name,
                    input.placeholder,
                    input.getAttribute("aria-label")
                ]
                    .join(" ")
                    .toLowerCase();

                return (
                    text.includes("captcha") ||
                    text.includes("capcha")
                );
            });

            if (!captchaInput) {
                return null;
            }

            if (!captchaInput.id) {
                captchaInput.id =
                    "__loginCaptchaInput";
            }

            return `#${CSS.escape(captchaInput.id)}`;
        });

        if (!inputSelector) {
            throw new Error(
                "Login CAPTCHA input field not found."
            );
        }

        console.log(
            "CAPTCHA input:",
            inputSelector
        );

        // ==================================================
        // STEP 9: CLEAR CAPTCHA
        // ==================================================

        await page.click(inputSelector, {
            clickCount: 3
        });

        await page.keyboard.press("Backspace");

        // ==================================================
        // STEP 10: FILL CAPTCHA
        // ==================================================

        await page.type(
            inputSelector,
            captcha,
            {
                delay: 50
            }
        );

        console.log(
            "Login CAPTCHA filled."
        );

        await sleep(10000);

        console.log("[OTP] Waiting for OTP from Android app...");

        const otp = await getOTP(mobileNumber);

        if (!otp || !/^\d{4,8}$/.test(String(otp))) {
            throw new Error("Invalid OTP received from API.");
        }

        console.log("[OTP] OTP received successfully.");

        await page.waitForSelector("#txt_OTP", {
            visible: true,
            timeout: 15000
        });

        await page.click("#txt_OTP", { clickCount: 3 });
        await page.keyboard.press("Backspace");

        await page.type("#txt_OTP", String(otp), {
            delay: 100
        });

        console.log("[OTP] OTP entered successfully.");

        console.log("\nOTP entered.");

        // ==================================================
        // STEP 11: FIND VERIFY OTP BUTTON
        // ==================================================

        console.log(
            "Finding Verify OTP button..."
        );

        const verifyButton =
            await page.waitForSelector(
                'button[name="submitButton"][value="VerifyOTP"]',
                {
                    visible: true,
                    timeout: 10000
                }
            );

        if (!verifyButton) {
            throw new Error(
                "Verify OTP button not found."
            );
        }

        console.log(
            "Verify OTP button found."
        );

        // ==================================================
        // STEP 12: CLICK VERIFY OTP
        // ==================================================

        console.log(
            "Clicking Verify OTP..."
        );

        await verifyButton.click();

        console.log(
            "Verify OTP clicked."
        );

        // ==================================================
        // STEP 13: WAIT FOR RESPONSE
        // ==================================================

        console.log(
            "Waiting for login response..."
        );

        await Promise.race([
            page.waitForNavigation({
                waitUntil: "domcontentloaded",
                timeout: 10000
            }).catch(() => null),

            sleep(5000)
        ]);

        await sleep(1500);

        console.log(
            "Response received."
        );

        console.log(
            "Current URL:",
            page.url()
        );

        // ==================================================
        // STEP 14: CHECK LOGIN RESULT
        // ==================================================

        const result = await page.evaluate(() => {
            const bodyText =
                document.body.innerText || "";

            const lowerText =
                bodyText.toLowerCase();

            return {
                bodyText,

                invalidCaptcha:
                    lowerText.includes(
                        "invalid captcha"
                    ) ||
                    lowerText.includes(
                        "invalid capcha"
                    ),

                invalidOtp:
                    lowerText.includes(
                        "invalid otp"
                    ) ||
                    lowerText.includes(
                        "incorrect otp"
                    ) ||
                    lowerText.includes(
                        "wrong otp"
                    ) ||
                    lowerText.includes(
                        "otp is invalid"
                    ),

                otpExpired:
                    lowerText.includes(
                        "otp expired"
                    ) ||
                    lowerText.includes(
                        "expired otp"
                    ),

                missingCredentials:
                    lowerText.includes(
                        "mobile number or otp is missing"
                    )
            };
        });
        console.log(result,'whatsssss')

        // ==================================================
        // INVALID CAPTCHA
        // ==================================================

        if (result.invalidCaptcha) {
            console.log(`
========================================
❌ INVALID CAPTCHA
========================================

The server rejected the CAPTCHA.
`);

            if (
                attempt >= MAX_LOGIN_ATTEMPTS
            ) {
                throw new Error(
                    `Invalid CAPTCHA after ${MAX_LOGIN_ATTEMPTS} attempts.`
                );
            }

            console.log(
                "Going back using website Back button..."
            );

            const backButton =
                await page.waitForSelector(
                    'button[onclick*="meebhoomi.ap.gov.in"]',
                    {
                        visible: true,
                        timeout: 10000
                    }
                );

            if (!backButton) {
                throw new Error(
                    "Website Back button not found."
                );
            }

            console.log(
                "Website Back button found."
            );

            await backButton.click();

            console.log(
                "Back button clicked."
            );

            // IMPORTANT:
            // Wait 20 seconds after clicking Back
            console.log(
                "Waiting 20 seconds..."
            );

            await sleep(20000);

            console.log(
                "20 seconds completed."
            );

            console.log(
                "Current URL:",
                page.url()
            );

            continue;
        }

        // ==================================================
        // INVALID OTP
        // ==================================================

        if (result.invalidOtp) {
            console.log(`
========================================
❌ INVALID OTP
========================================

The OTP entered was rejected.

Please restart the login and enter
the correct OTP.
`);

            if (
                attempt >= MAX_LOGIN_ATTEMPTS
            ) {
                throw new Error(
                    `Invalid CAPTCHA after ${MAX_LOGIN_ATTEMPTS} attempts.`
                );
            }

            console.log(
                "Going back using website Back button..."
            );

            const backButton =
                await page.waitForSelector(
                    'button[onclick*="meebhoomi.ap.gov.in"]',
                    {
                        visible: true,
                        timeout: 10000
                    }
                );

            if (!backButton) {
                throw new Error(
                    "Website Back button not found."
                );
            }

            console.log(
                "Website Back button found."
            );

            await backButton.click();

            console.log(
                "Back button clicked."
            );

            // IMPORTANT:
            // Wait 20 seconds after clicking Back
            console.log(
                "Waiting 20 seconds..."
            );

            await sleep(20000);

            console.log(
                "20 seconds completed."
            );

            console.log(
                "Current URL:",
                page.url()
            );

            continue;
        }

        // ==================================================
        // OTP EXPIRED
        // ==================================================

        if (result.otpExpired) {
            console.log(`
========================================
❌ OTP EXPIRED
========================================

Please request a new OTP.
`);

            return false;
        }

        // ==================================================
        // MOBILE / OTP MISSING
        // ==================================================

        if (result.missingCredentials) {
            console.log(`
========================================
❌ MOBILE NUMBER OR OTP IS MISSING
========================================
`);

            if (
                attempt >= MAX_LOGIN_ATTEMPTS
            ) {
                throw new Error(
                    `Mobile number/OTP missing after ${MAX_LOGIN_ATTEMPTS} attempts.`
                );
            }

            const backButton =
                await page.waitForSelector(
                    'button[onclick*="meebhoomi.ap.gov.in"]',
                    {
                        visible: true,
                        timeout: 10000
                    }
                );

            if (!backButton) {
                throw new Error(
                    "Website Back button not found."
                );
            }

            console.log(
                "Clicking website Back button..."
            );

            await backButton.click();

            console.log(
                "Back button clicked."
            );

            console.log(
                "Waiting 20 seconds..."
            );

            await sleep(20000);

            console.log(
                "20 seconds completed."
            );

            continue;
        }

        // ==================================================
        // FINAL SUCCESS CHECK
        // ==================================================

        await sleep(3000);

        const finalUrl = page.url();

        const finalText =
            await page.evaluate(() => {
                return document.body.innerText || "";
            });

        const finalLower =
            finalText.toLowerCase();

        if (
            finalLower.includes(
                "invalid captcha"
            ) ||
            finalLower.includes(
                "invalid capcha"
            )
        ) {
            console.log(
                "❌ CAPTCHA was rejected."
            );

            continue;
        }

        if (
            finalLower.includes(
                "invalid otp"
            ) ||
            finalLower.includes(
                "incorrect otp"
            ) ||
            finalLower.includes(
                "wrong otp"
            )
        ) {
            console.log(
                "❌ OTP was rejected."
            );

            return false;
        }

        if (
            finalLower.includes(
                "mobile number or otp is missing"
            )
        ) {
            console.log(
                "❌ Mobile number or OTP is missing."
            );

            continue;
        }

        // ==================================================
        // SUCCESS
        // ==================================================

        console.log(`
========================================
✅ LOGIN REQUEST COMPLETED
========================================
`);

        console.log(
            "Final URL:",
            finalUrl
        );

        console.log(
            "✅ No OTP/CAPTCHA error detected."
        );

        return true;
    }

    throw new Error(
        `Login failed after ${MAX_LOGIN_ATTEMPTS} attempts.`
    );
}

async function resetAdangalPage(page) {
    console.log("[SESSION] Returning to Adangal starting page...");

    await page.goto(`${URL}/VAdangal/AdangalPage`, {
        waitUntil: "domcontentloaded",
        timeout: 60000
    });

    await page.waitForSelector("#dl_district", {
        visible: true,
        timeout: 30000
    });

    console.log("[SESSION] Adangal page ready for next request.");
}

async function openAdangal(page) {
    console.log("Opening Mee Adangal...");

    if (!page.url().includes("/VAdangal/AdangalPage")) {
        await page.waitForSelector("#GetAddangalPage", {
            visible: true,
            timeout: 30000,
        });

        await Promise.all([
            page.waitForFunction(
                () => location.pathname.includes("/VAdangal/AdangalPage"),
                { timeout: 45000 },
            ),
            page.click("#GetAddangalPage"),
        ]);
    }

    await page.waitForSelector("#dl_district", {
        visible: true,
        timeout: 30000,
    });

    console.log("Current URL:", page.url());
}

async function selectByPartialText(page, selector, searchText, name) {
    await page.waitForSelector(selector, {
        visible: true,
        timeout: 30000,
    });

    await page.waitForFunction(
        (sel) => {
            const select = document.querySelector(sel);

            return select && select.options && select.options.length > 1;
        },
        { timeout: 30000 },
        selector,
    );

    const options = await page.$$eval(`${selector} option`, (items) =>
        items.map((option) => ({
            text: option.textContent.trim(),
            value: option.value,
        })),
    );

    console.log(`\nAvailable ${name} options:`);

    options.forEach((option) => {
        console.log(`TEXT: "${option.text}" | VALUE: "${option.value}"`);
    });

    function normalizeText(value) {
        return String(value || "")
            .trim()
            .replace(/\s+/g, " ")
            .toLowerCase();
    }

    const normalizedSearch = normalizeText(searchText);

    const exactMatches = options.filter(
        (option) => normalizeText(option.text) === normalizedSearch
    );

    let match = exactMatches[0];

    if (!match) {
        const partialMatches = options.filter(
            (option) => normalizeText(option.text).includes(normalizedSearch)
        );

        if (partialMatches.length === 1) {
            match = partialMatches[0];
        } else if (partialMatches.length > 1) {
            throw new Error(
                `${name} "${searchText}" matched multiple options:\n` +
                partialMatches.map((option) => option.text).join("\n")
            );
        }
    }

    if (!match) {
        throw new Error(
            `${name} "${searchText}" was not found.\n` +
            `Available options:\n` +
            options.map((o) => o.text).join("\n"),
        );
    }

    console.log(`Selecting ${name}: ${match.text}`);

    await page.select(selector, match.value);

    const selectedValue = await page.$eval(
        selector,
        (element) => element.value
    );

    if (selectedValue !== match.value) {
        throw new Error(
            `${name} selection failed. Expected: ${match.value}, Got: ${selectedValue}`
        );
    }

    console.log(`${name} selected and verified successfully.`);

    return match;
}

async function selectDistrict(page, district, mandal) {
    console.log(`Selecting District: ${district}`);

    // Capture existing Mandal options
    const previousOptions = await page.$eval(
        "#dl_mandal",
        (element) =>
            Array.from(element.options)
                .map(option => `${option.value}:${option.textContent.trim()}`)
                .join("|")
    );

    // Select and verify District
    await selectByPartialText(
        page,
        "#dl_district",
        district,
        "District"
    );

    // Wait for Mandal options to refresh
    await page.waitForFunction(
        (oldOptions) => {
            const mandal = document.querySelector("#dl_mandal");

            if (!mandal || mandal.disabled || mandal.options.length <= 1) {
                return false;
            }

            const currentOptions = Array.from(mandal.options)
                .map(option => `${option.value}:${option.textContent.trim()}`)
                .join("|");

            return currentOptions !== oldOptions;
        },
        { timeout: 30000 },
        previousOptions
    );

    console.log("Mandal options updated successfully.");
    const mandalMatches = await page.$$eval(
        "#dl_mandal option",
        (options, expected) => {
            const normalize = value =>
                String(value || "")
                    .trim()
                    .replace(/\s+/g, " ")
                    .toLowerCase();

            return options.filter(option =>
                normalize(option.textContent).includes(normalize(expected))
            ).map(option => ({
                text: option.textContent.trim(),
                value: option.value
            }));
        },
        mandal
    );

    if (mandalMatches.length === 0) {
        throw new Error(
            `Expected mandal "${mandal}" was not found after district selection.`
        );
    }

    if (mandalMatches.length > 1) {
        throw new Error(
            `Multiple mandal matches found for "${mandal}":\n` +
            mandalMatches.map(item => item.text).join("\n")
        );
    }

    console.log(
        `Verified mandal availability: ${mandalMatches[0].text}`
    );

}

async function selectMandal(page, mandal, village) {
    console.log(`Selecting Mandal: ${mandal}`);

    const previousOptions = await page.$eval(
        "#dl_village",
        (element) =>
            Array.from(element.options)
                .map((option) => `${option.value}:${option.textContent.trim()}`)
                .join("|")
    );

    await selectByPartialText(page, "#dl_mandal", mandal, "Mandal");

    await page.waitForFunction(
        (oldOptions) => {
            const village = document.querySelector("#dl_village");

            if (!village || village.disabled || village.options.length <= 1) {
                return false;
            }

            const currentOptions = Array.from(village.options)
                .map((option) => `${option.value}:${option.textContent.trim()}`)
                .join("|");

            return currentOptions !== oldOptions;
        },
        { timeout: 30000 },
        previousOptions
    );

    console.log("Village options updated successfully.");
    const villageMatches = await page.$$eval(
        "#dl_village option",
        (options, expected) => {
            const normalize = value =>
                String(value || "")
                    .trim()
                    .replace(/\s+/g, " ")
                    .toLowerCase();

            return options
                .filter(option =>
                    normalize(option.textContent).includes(normalize(expected))
                )
                .map(option => ({
                    text: option.textContent.trim(),
                    value: option.value
                }));
        },
        village
    );

    if (villageMatches.length === 0) {
        throw new Error(
            `Expected village "${village}" was not found after mandal selection.`
        );
    }

    if (villageMatches.length > 1) {
        throw new Error(
            `Multiple village matches found for "${village}":\n` +
            villageMatches.map(item => item.text).join("\n")
        );
    }

    console.log(
        `Verified village availability: ${villageMatches[0].text}`
    );
}

async function selectVillage(page, village) {
    console.log(`Selecting Village: ${village}`);

    const selected = await selectByPartialText(
        page,
        "#dl_village",
        village,
        "Village"
    );

    await page.waitForFunction(
        () => {
            const radios = Array.from(
                document.querySelectorAll('input[type="radio"]')
            );

            return radios.some(radio =>
                !radio.disabled &&
                radio.getClientRects().length > 0
            );
        },
        { timeout: 30000 }
    );

    const selectedValue = await page.$eval(
        "#dl_village",
        element => element.value
    );

    if (selectedValue !== selected.value) {
        throw new Error(
            `Village verification failed: ${village}`
        );
    }

    console.log(`Village selected and verified: ${village}`);
}

async function selectROR1B(page) {
    console.log("Selecting ROR-1B...");

    await page.waitForSelector("#PahaniROR1B", {
        visible: true,
        timeout: 30000,
    });

    // .check({force:true}) equivalent: click via evaluate so visibility/
    // pointer-event checks that page.click() would enforce don't block it.
    await page.evaluate(() => {
        const el = document.querySelector("#PahaniROR1B");

        if (el && !el.checked) {
            el.click();
        }
    });

    await page.waitForFunction(
        () => {
            const element = document.querySelector("#PahaniROR1B");
            return element && element.checked === true;
        },
        { timeout: 10000 },
    );

    console.log("ROR-1B selection verified.");

    // Puppeteer has no getByLabel(). Resolve the "One Khata" label's
    // associated input via `for`/id, or an input nested inside the label.
    await page.waitForFunction(
        () => {
            const labels = Array.from(document.querySelectorAll("label"));

            return labels.some((l) => l.textContent.trim() === "One Khata");
        },
        { timeout: 30000 },
    );

    await page.evaluate(() => {
        const labels = Array.from(document.querySelectorAll("label"));
        const label = labels.find((l) => l.textContent.trim() === "One Khata");

        if (!label) {
            throw new Error('Label "One Khata" not found');
        }

        let input = label.htmlFor
            ? document.getElementById(label.htmlFor)
            : null;

        if (!input) {
            input = label.querySelector("input");
        }

        if (!input) {
            throw new Error('Input for "One Khata" label not found');
        }

        if (!input.checked) {
            input.click();
        }
    });


    await page.waitForFunction(
        () => {
            const label = Array.from(
                document.querySelectorAll("label")
            ).find(l => l.textContent.trim() === "One Khata");

            if (!label) return false;

            const input = label.htmlFor
                ? document.getElementById(label.htmlFor)
                : label.querySelector("input");

            return input && input.checked === true;
        },
        { timeout: 10000 },
    );

    console.log("One Khata selection verified.");

    await page.waitForSelector("#txt_NumberType", {
        visible: true,
        timeout: 30000,
    });

    console.log("Khata field is visible.");
}



async function selectAdangal(page) {
    console.log("Selecting Adangal...");

    await page.waitForSelector("#PahaniAdangal", {
        visible: true,
        timeout: 30000,
    });

    // Select Adangal
    await page.evaluate(() => {
        const el = document.querySelector("#PahaniAdangal");

        if (el && !el.checked) {
            el.click();
        }
    });

    await page.waitForFunction(() => {
        const element = document.querySelector("#PahaniAdangal");
        return element && element.checked === true;
    }, { timeout: 10000 });

    console.log("Adangal selection verified.");

    // Wait until either LP or Survey Number group is visible
    await page.waitForFunction(() => {
        const groups = [
            document.querySelector("#MyselectionsAdangal"),
            document.querySelector("#MyScetionLPMap")
        ];

        return groups.some(group =>
            group && group.style.display !== "none"
        );
    }, { timeout: 30000 });

    // Select the radio button from the visible group
    const selectedOption = await page.evaluate(() => {
        const groups = [
            document.querySelector("#MyselectionsAdangal"),
            document.querySelector("#MyScetionLPMap")
        ];

        const visibleGroup = groups.find(group =>
            group && group.style.display !== "none"
        );

        if (!visibleGroup) {
            throw new Error("No visible LP/Survey Number group found.");
        }

        const labels = Array.from(
            visibleGroup.querySelectorAll("label")
        );

        const label = labels.find(l =>
            ["One LP Number", "One Survey Number"].includes(
                l.textContent.trim()
            )
        );

        if (!label) {
            throw new Error("LP/Survey Number label not found.");
        }

        const input = document.getElementById(label.htmlFor);

        if (!input) {
            throw new Error(
                `Radio input for "${label.textContent.trim()}" not found.`
            );
        }

        if (!input.checked) {
            input.click();
        }

        return {
            name: label.textContent.trim(),
            id: input.id,
            value: input.value
        };
    });

    console.log(
        `${selectedOption.name} selected. Value: ${selectedOption.value}`
    );

    // Verify exact radio selection
    await page.waitForFunction((id) => {
        const input = document.getElementById(id);
        return input && input.checked === true;
    }, { timeout: 10000 }, selectedOption.id);

    console.log(`${selectedOption.name} selection verified.`);

    // Wait for number input field
    await page.waitForSelector("#txt_NumberType", {
        visible: true,
        timeout: 30000,
    });

    console.log("Survey field is visible.");
}



async function selectPattadar(page, pattadar) {
    console.log("Selecting PattadarName...");

    await page.waitForSelector("#PattadarROR1B", {
        visible: true,
        timeout: 30000,
    });

    // .check({force:true}) equivalent: click via evaluate so visibility/
    // pointer-event checks that page.click() would enforce don't block it.
    await page.evaluate(() => {
        const el = document.querySelector("#PattadarROR1B");

        if (el && !el.checked) {
            el.click();
        }
    });

    await page.waitForFunction(
        () => {
            const element = document.querySelector("#PattadarROR1B");
            return element && element.checked === true;
        },
        { timeout: 10000 },
    );

    console.log("Pattadar name selection verified.");

    console.log(`Selecting Pattadar: ${pattadar}`);

    const selected = await selectByPartialText(
        page,
        "#dl_Pattdar",
        pattadar,
        "Pattadar Name"
    );

    await page.waitForFunction(
        () => {
            const radios = Array.from(
                document.querySelectorAll('input[type="radio"]')
            );

            return radios.some(radio =>
                !radio.disabled &&
                radio.getClientRects().length > 0
            );
        },
        { timeout: 30000 }
    );

    const selectedValue = await page.$eval(
        "#dl_Pattdar",
        element => element.value
    );

    if (selectedValue !== selected.value) {
        throw new Error(
            `Pattadar verification failed: ${pattadar}`
        );
    }

    console.log(`Pattadar selected and verified: ${pattadar}`);
}

async function enterKhata(page, khataNo) {
    console.log(`Entering Khata Number: ${khataNo}`);

    const selector = "#txt_NumberType";

    await page.waitForSelector(selector, {
        visible: true,
        timeout: 30000
    });

    await page.click(selector, { clickCount: 3 });
    await page.keyboard.press("Backspace");

    await page.type(selector, String(khataNo));

    const enteredValue = await page.$eval(
        selector,
        element => element.value.trim()
    );

    if (enteredValue !== String(khataNo).trim()) {
        throw new Error(
            `Khata verification failed. Expected: ${khataNo}, Got: ${enteredValue}`
        );
    }

    console.log(`Khata number verified: ${enteredValue}`);
}
async function enterSurvey(page, surveyNo) {
    console.log(`Entering Survey Number: ${surveyNo}`);

    const selector = "#txt_NumberType";

    await page.waitForSelector(selector, {
        visible: true,
        timeout: 30000
    });

    await page.click(selector, { clickCount: 3 });
    await page.keyboard.press("Backspace");

    await page.type(selector, String(surveyNo));

    const enteredValue = await page.$eval(
        selector,
        element => element.value.trim()
    );

    if (enteredValue !== String(surveyNo).trim()) {
        throw new Error(
            `Survey verification failed. Expected: ${surveyNo}, Got: ${enteredValue}`
        );
    }

    console.log(`Survey number verified: ${enteredValue}`);
}

async function fillCaptcha(page, text) {
    await page.waitForSelector("#txt_Captch", {
        visible: true,
        timeout: 15000
    });

    await page.click("#txt_Captch", {
        clickCount: 3
    });

    await page.keyboard.press("Backspace");

    await page.type("#txt_Captch", String(text));

    console.log("[CAPTCHA] Input field updated.");
}

async function refreshCaptcha(page) {
    console.log("[CAPTCHA] Checking current CAPTCHA image...");

    const previousImage = await page.$eval(
        "#m_imgCaptcha",
        img => img.src
    );

    console.log("[CAPTCHA] Current image found:", !!previousImage);

    console.log("[CAPTCHA] Clicking refresh button: #refCaptcha");

    await page.click("#refCaptcha");

    console.log("[CAPTCHA] Waiting for image update...");

    await page.waitForFunction(
        previousSrc => {
            const img = document.querySelector("#m_imgCaptcha");

            return (
                img &&
                img.complete &&
                img.naturalWidth > 0 &&
                img.src !== previousSrc
            );
        },
        { timeout: 15000 },
        previousImage
    );

    console.log("[CAPTCHA] New image loaded successfully.");

    return await page.$eval(
        "#m_imgCaptcha",
        img => img.src
    );
}


async function captureCaptchaResponse(page) {
    console.log("[CAPTCHA] Waiting for generateCaptchaNew response...");

    const response = await page.waitForResponse(
        response =>
            response.url().includes("VAdangal/generateCaptchaNew") &&
            response.request().method() === "POST" &&
            response.status() === 200,
        { timeout: 30000 }
    );

    console.log("[CAPTCHA] POST request detected!");
    console.log("[CAPTCHA] URL:", response.url());
    console.log("[CAPTCHA] Status:", response.status());

    const data = await response.json();

    console.log("\n========== CAPTCHA API RESPONSE ==========");
    console.log(JSON.stringify(data, null, 2));
    console.log("==========================================\n");
    const sumItem = data.find(item => item.Key === "sum");

    console.log("[CAPTCHA] Sum response:", sumItem);
    return sumItem;
}


async function clickFetch(page) {
    console.log("[FETCH] Waiting for button...");

    await page.waitForSelector("#btn_submit", {
        visible: true,
        timeout: 30000
    });

    // Close autocomplete suggestions
    await page.keyboard.press("Escape");

    await sleep(500);

    // Scroll button into view
    await page.$eval("#btn_submit", el => {
        el.scrollIntoView({
            behavior: "instant",
            block: "center"
        });
    });

    await sleep(500);

    // Verify what is covering the button
    const details = await page.$eval("#btn_submit", el => {
        const rect = el.getBoundingClientRect();

        const topElement = document.elementFromPoint(
            rect.left + rect.width / 2,
            rect.top + rect.height / 2
        );

        return {
            disabled: el.disabled,
            topElement: topElement?.id,
            topElementTag: topElement?.tagName,
            topElementClass: topElement?.className
        };
    });

    console.log("[FETCH] Click diagnostics:", details);

    if (details.disabled) {
        throw new Error("[FETCH] Button is disabled.");
    }

    console.log("[FETCH] Clicking button...");

    await page.click("#btn_submit", {
        delay: 150
    });

    console.log("[FETCH] Click dispatched.");

    await sleep(5000);

    console.log("[FETCH] Current URL:", page.url());
}


    // const district = "Krishna";
    // const mandal = "PENAMALURU";
    // const village = "PEDAPULIPAKA";
    // const pattadarname = "Yalavarthi Srinivasa Rao (5003)";
    // const khataNumber = "901";
    // const surveyNumber = "20";
    // const propertyId = "ABCSUIGIYUWG1271783827AHDV";

async function processSingleRequest(page, request) {

    const {
        district,
        mandal,
        village,
        khataNumber,
        surveyNumber,
        pattadarname,
        docType,
        requestId,
        env='prod'
    } = request;

    let activeStep = "Opening Adangal";

    try {

        // Your existing request-specific workflow goes here:
        // 1. Open Adangal
        // 2. Select District, Mandal and Village
        // 3. Perform the portal's CAPTCHA verification
        // 4. Execute ROR / ADANGAL / PATTADAR workflow
        // 5. Fetch records
        // 6. Capture screenshot

        // Return individual result

        await openAdangal(page);

        activeStep = "Selecting District";
        await selectDistrict(page, district, mandal);

        activeStep = "Selecting Mandal";
        await selectMandal(page, mandal, village);

        activeStep = "Selecting Village";
        await selectVillage(page, village);

        console.log("District, Mandal and Village selection completed.");


        activeStep = "Refreshing CAPTCHA";

        console.log("========================================");
        console.log("[CAPTCHA] STARTING CAPTCHA REFRESH");
        console.log("========================================");

        const captchaResponsePromise = captureCaptchaResponse(page);

        const captchaImage = await refreshCaptcha(page);

        const captchaResponse = await captchaResponsePromise;

        console.log("[CAPTCHA] Captured item:", captchaResponse);
        console.log("[CAPTCHA] Image captured:", !!captchaImage);

        console.log("========================================");
        console.log("[CAPTCHA] REFRESH COMPLETED");
        console.log("========================================");
        const captchaValue = captchaResponse?.Value

        await fillCaptcha(page, captchaValue);


        if (docType === "ROR") {

            // ========================================
            // ROR-1B WORKFLOW
            // ========================================

            activeStep = "Selecting ROR-1B and One Khata";
            await selectROR1B(page);

            activeStep = "Entering Khata number";

            await enterKhata(page, khataNumber);

            // Add ROR-specific steps here


        } else if (docType === "ADANGAL") {

            // ========================================
            // ADANGAL WORKFLOW
            // ========================================

            activeStep = "Selecting Adangal and Survey";
            await selectAdangal(page);


            await enterSurvey(page, surveyNumber)

            // Add Adangal-specific steps here


        } else if (docType === "PATTADAR") {

            // ========================================
            // PATTADAR WORKFLOW
            // ========================================

            activeStep = "Selecting Pattadar Name";
            await selectPattadar(page, pattadarname);


            // Your existing Pattadar-specific workflow goes here


        } else {
            throw new Error(`Invalid docType: ${docType}`);
        }

        activeStep = "Fetching Records";

        console.log("[DATA] Listening for API response...");


        const dataResponsePromise = page.waitForResponse(
            response =>
                (
                    response.url().includes("VAdangal/SyAdangalROR") ||
                    response.url().includes("VAdangal/Ror1B") ||
                    response.url().includes("VAdangal/Adangal")
                ) &&
                response.status() === 200,
            { timeout: 30000 }
        );

        await clickFetch(page);

        const dataResponse = await dataResponsePromise;

        console.log("[DATA] Request URL:", dataResponse.url());

        const responseData = await dataResponse.json();

        console.log("[DATA] Response:", JSON.stringify(responseData, null, 2));

        if (responseData.Code != 100) {
            throw new Error(
                `Portal returned unsuccessful response. Code: ${responseData.Code}`
            );
        }
        

        // Capture screenshot
        const screenshotBuffer = await page.screenshot({
            fullPage: true,
        });

        let screenshotBlobUrl = null;
        const folderName =
            env?.toLowerCase() === "prod"
                ? "Andhra"
                : env?.toLowerCase() === "dev"
                    ? "Dev_Andhra"
                    : "QA_Andhra";
        try {
            screenshotBlobUrl = await uploadToBlob(
                screenshotBuffer,
                `${folderName}/${docType}/result_${requestId}.png`
            );

            console.log("[DATA] Screenshot uploaded:", screenshotBlobUrl);

        } catch (e) {
            console.error("Blob Upload Failed (result):", e.message);
        }

        const finalResult = {
            data: responseData.Data,
            blobUrl: screenshotBlobUrl,
            requestId
        };


        console.log(`
    ========================================
    FETCH COMPLETED SUCCESSFULLY
    ========================================
    `);

        console.log("Page after click screenshot:", finalResult);
        logMessage("Workflow reached its completion message.");
        return finalResult;

    } catch (error) {

        console.error(
            `[REQUEST ${requestId}] Failed at ${activeStep}:`,
            error.message
        );

        throw error;
    }
    
}
    
async function crawlAndhraDetailsSelf(requests) {
    const results = [];
    
    let browser = null;
    let page = null;
    let activeStep = "Configuration validation";
    let batchError = null;

    try {
        if (!Array.isArray(requests) || requests.length === 0) {
            throw new Error("No property requests received.");
        }
        

        const firstRequest = requests[0];
        const env = firstRequest.env?.toLowerCase();

        const webhookUrl =
            env === "prod"
                ? process.env.ANDHRA_PROD_WEBHOOK_URL
                : env === "dev"
                    ? process.env.ANDHRA_DEV_WEBHOOK_URL
                    : process.env.ANDHRA_QA_WEBHOOK_URL;

        if (!webhookUrl) {
            throw new Error(`Webhook URL is missing for environment: ${env}`);
        }

        for (const request of requests) {
            validateConfig(request);
        }

        console.log(`[QUEUE] Received ${requests.length} requests.`);
        logMessage("Script started.");

        // browser = await puppeteer.launch({
        //     headless: false,
        //     defaultViewport: null,
        //     slowMo: 200,
        //     args: [
        //         "--no-sandbox",
        //         "--start-maximized",
        //         "--disable-blink-features=AutomationControlled",
        //     ],
        // });

        // browser = await puppeteer.launch({
        //     executablePath: puppeteer.executablePath(),
        //     headless: false,
        //     defaultViewport: null,
        //     args: [
        //         "--no-sandbox",
        //         "--disable-setuid-sandbox",
        //         "--disable-dev-shm-usage",
        //         "--disable-gpu",
        //         "--disable-blink-features=AutomationControlled"
        //     ]
        // });
        console.log("Browser path:", puppeteer.executablePath());
        browser = await puppeteer.launch({
            executablePath: puppeteer.executablePath(),
            headless: true,
            defaultViewport: null,
            slowMo: 200,
            args: [
                "--no-sandbox",
                "--disable-setuid-sandbox",
                "--disable-dev-shm-usage",
                "--disable-gpu"
            ]
        });

        page = await browser.newPage();

        await page.setViewport({
            width: 1600,
            height: 900,
        });

        page.setDefaultTimeout(30000);

        page.on("pageerror", (error) => {
            console.log("PAGE ERROR:", error.message);
        });

        console.log("Opening MeeBhoomi...");

        await page.goto(URL, {
            waitUntil: "domcontentloaded",
            timeout: 90000,
        });

        // Existing login function call — leave its implementation unchanged.
        activeStep = "Login";
        await waitForManualLogin(page);
        const sessionStartTime = Date.now();
        const SESSION_LIMIT = 17 * 60 * 1000; // 17 minutes
        try {

        for (let i = 0; i < requests.length; i++) {
            const request = requests[i];

            const elapsedTime = Date.now() - sessionStartTime;

            if (elapsedTime >= SESSION_LIMIT) {
                for (let j = i; j < requests.length; j++) {
                    results.push({
                        request: requests[j],
                        success: false,
                        status: "NOT_PROCESSED",
                        message: "Session time limit reached"
                    });
                }
                break;
            }

            try {
                console.log(`Processing request ${i + 1}/${requests.length}`);

                const data = await processSingleRequest(page, request);

                results.push({
                    request,
                    success: true,
                    status: "COMPLETED",
                    data
                });

            } catch (error) {
                console.error(`Request ${i + 1} failed:`, error.message);

                results.push({
                    request,
                    success: false,
                    status: "FAILED",
                    message: error.message
                });

            } finally {
                // Reset page whether request succeeded or failed
                try {
                    await resetAdangalPage(page);
                } catch (resetError) {
                    console.error("[SESSION] Failed to reset Adangal page:", resetError.message);

                    throw new Error(
                        `Unable to reset Adangal page after request ${i + 1}: ${resetError.message}`
                    );
                }
            }

            // AFTER processing: check whether time limit was reached
            if (Date.now() - sessionStartTime >= SESSION_LIMIT) {
                for (let j = i + 1; j < requests.length; j++) {
                    results.push({
                        request: requests[j],
                        success: false,
                        status: "NOT_PROCESSED",
                        message: "Session time limit reached"
                    });
                }

                break;
            }
        }
        } catch (error) {
            console.error("[BATCH] Unexpected error:", error.message);
            batchError = error.message;
        }

        const completed = results.filter(r => r.status === "COMPLETED").length;
        const failed = results.filter(r => r.status === "FAILED").length;
        const notProcessed = results.filter(r => r.status === "NOT_PROCESSED").length;

        const finalPayload = {
            success:true,
            total: requests.length,
            completed,
            failed,
            notProcessed,
            batchError,
            results
        };
        const Webhookpayload = {
            "success": true,
            "total": requests.length,
            "data": finalPayload
        }

        try {
            const response = await axios.post(
                webhookUrl,
                Webhookpayload,
                {
                    headers: {
                        "Content-Type": "application/json",
                        "x-webhook-secret": process.env.WEBHOOK_SECRET
                    },
                    timeout: 60000
                }
            );

            console.log("[WEBHOOK] Results submitted successfully:", response.status);

        } catch (error) {
            console.error(
                "[WEBHOOK] Failed to submit results:",
                error.response?.data || error.message
            );
        }

        return finalPayload;
    }
    catch (error) {
        console.error("\n========================================");
        console.error("EXECUTION FAILED");
        console.error("========================================");

        console.error("Failed step:", activeStep);
        console.error("Error:", error.message);

        logMessage(`Execution failed at step: ${activeStep}`);
        logMessage(`Error: ${error.message}`);

        if (page && !page.isClosed()) {
            try {
                const screenshotName = `error-${Date.now()}.png`;

                const screenshot = await captureScreenshot(
                    page,
                    screenshotName
                );

                logMessage(
                    `Error screenshot saved: ${screenshot.localPath}`
                );
            } catch (screenshotError) {
                console.error(
                    "Screenshot capture failed:",
                    screenshotError.message
                );
            }
        }

        // await waitForEnter("Press ENTER to exit: ");

        if (browser) {
            try {
                await browser.close();
            } catch (e) { }
        }

        throw error;

    } finally {
        if (browser && browser.isConnected()) {
            await browser.close();
            console.log("[SESSION] Browser closed.");
        }
    }

}


module.exports = {
    crawlAndhraDetailsSelf
};

// main();

