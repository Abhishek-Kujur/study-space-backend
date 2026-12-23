// backend/src/scripts/seed-scale.ts
// Dev-only clean-slate reset and large-scale dataset seeder.
// Run with: npm run db:seed-scale
// Pass --force-dev only if intentionally running against a non-localhost dev host.

import dotenv from "dotenv";
dotenv.config();

import crypto from "crypto";
import bcrypt from "bcrypt";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import pool from "../db";

type Shift = "full" | "first_half" | "second_half";
type Duration = "daily" | "weekly" | "monthly";

interface PlanRow extends RowDataPacket {
  id: number;
  name: string;
  duration_type: Duration;
  shift_type: Shift;
  price: string | number;
}

interface SeatRow {
  id: number;
  seat_identifier: string;
  is_operational: boolean;
}

const CHUNK_SIZE = 2500;
const STUDENT_COUNT = 100_000;
const SEAT_COUNT = 150;
const HISTORY_DAYS = 949; // ~2.6 years back
const FUTURE_DAYS = 219; // ~0.6 years ahead (1,169 inclusive calendar days across ~3.2 yrs)
const OFFLINE_SEAT_IDENTIFIERS = new Set([
  "C37",
  "C74",
  "C108",
  "C129",
  "C146",
]);

// 350+ curated authentic Indian first names
const FIRST_NAMES: readonly string[] = [
  "Aarav",
  "Vivaan",
  "Aditya",
  "Vihaan",
  "Arjun",
  "Sai",
  "Reyansh",
  "Ayaan",
  "Krishna",
  "Ishaan",
  "Shaurya",
  "Atharv",
  "Advik",
  "Pranav",
  "Kabir",
  "Ansh",
  "Dhruv",
  "Ritvik",
  "Aarush",
  "Rohan",
  "Siddharth",
  "Vikram",
  "Rahul",
  "Karan",
  "Nikhil",
  "Harsh",
  "Varun",
  "Gaurav",
  "Abhishek",
  "Manish",
  "Saurabh",
  "Tushar",
  "Ankit",
  "Deepak",
  "Prashant",
  "Rajesh",
  "Suresh",
  "Mahesh",
  "Ramesh",
  "Dinesh",
  "Mukesh",
  "Naresh",
  "Ganesh",
  "Umesh",
  "Hitesh",
  "Ritesh",
  "Nitesh",
  "Jitesh",
  "Amit",
  "Sumit",
  "Rohit",
  "Mohit",
  "Lalit",
  "Punit",
  "Vinit",
  "Sunit",
  "Akash",
  "Vikas",
  "Prakash",
  "Subhash",
  "Kailash",
  "Avinash",
  "Ashish",
  "Manoj",
  "Vinod",
  "Pramod",
  "Amod",
  "Pankaj",
  "Neeraj",
  "Dheeraj",
  "Suraj",
  "Yuvraj",
  "Brajesh",
  "Nagesh",
  "Yogesh",
  "Lokesh",
  "Rakesh",
  "Kamlesh",
  "Bhavesh",
  "Devesh",
  "Jayesh",
  "Paresh",
  "Nilesh",
  "Shailesh",
  "Ketan",
  "Chetan",
  "Chandan",
  "Nandan",
  "Kundan",
  "Sandeep",
  "Pradeep",
  "Kuldeep",
  "Jaideep",
  "Mandeep",
  "Navdeep",
  "Gagandeep",
  "Harpreet",
  "Gurpreet",
  "Manpreet",
  "Jaspreet",
  "Arshdeep",
  "Simranjeet",
  "Paramjeet",
  "Inderjeet",
  "Karanveer",
  "Ranveer",
  "Rajveer",
  "Satyam",
  "Shivam",
  "Sundaram",
  "Shubham",
  "Rishabh",
  "Raghav",
  "Madhav",
  "Keshav",
  "Pranay",
  "Tanmay",
  "Chinmay",
  "Mrinmay",
  "Ameya",
  "Omkar",
  "Shreyas",
  "Tejas",
  "Suhas",
  "Mandar",
  "Sagar",
  "Tarak",
  "Mayank",
  "Shashank",
  "Priyank",
  "Kartik",
  "Hardik",
  "Ritwik",
  "Sattvik",
  "Lakshya",
  "Akshat",
  "Arpit",
  "Mudit",
  "Udit",
  "Pulkit",
  "Anirudh",
  "Devansh",
  "Darshan",
  "Harshal",
  "Kushal",
  "Vishal",
  "Nihal",
  "Soham",
  "Vedant",
  "Yash",
  "Parth",
  "Sarthak",
  "Utkarsh",
  "Pratyush",
  "Ayush",
  "Piyush",
  "Anurag",
  "Chirag",
  "Sameer",
  "Aamir",
  "Farhan",
  "Imran",
  "Irfan",
  "Salman",
  "Armaan",
  "Zoya",
  "Sana",
  "Ayesha",
  "Alia",
  "Sara",
  "Ananya",
  "Aadhya",
  "Diya",
  "Pari",
  "Myra",
  "Ira",
  "Anvi",
  "Kiara",
  "Saanvi",
  "Aarohi",
  "Navya",
  "Kavya",
  "Bhavya",
  "Divya",
  "Nitya",
  "Satya",
  "Priya",
  "Riya",
  "Siya",
  "Jiya",
  "Kriti",
  "Aditi",
  "Prakriti",
  "Smriti",
  "Shruti",
  "Stuti",
  "Khyati",
  "Swati",
  "Pragati",
  "Unnati",
  "Sneha",
  "Neha",
  "Megha",
  "Rekha",
  "Shikha",
  "Radha",
  "Sudha",
  "Medha",
  "Vasudha",
  "Anuradha",
  "Meera",
  "Mira",
  "Tara",
  "Naina",
  "Nandini",
  "Roshni",
  "Ragini",
  "Shalini",
  "Nalini",
  "Malini",
  "Kamini",
  "Yamini",
  "Damini",
  "Padmini",
  "Rohini",
  "Suhani",
  "Shivani",
  "Bhavani",
  "Kalyani",
  "Devyani",
  "Anjali",
  "Sonali",
  "Monali",
  "Mrunali",
  "Rupali",
  "Deepali",
  "Vaishali",
  "Shefali",
  "Kajal",
  "Payal",
  "Komal",
  "Sonal",
  "Minal",
  "Hinal",
  "Kinnari",
  "Gauri",
  "Mayuri",
  "Madhuri",
  "Kasturi",
  "Manjiri",
  "Pallavi",
  "Janhavi",
  "Madhavi",
  "Bhargavi",
  "Manasvi",
  "Tejasvi",
  "Tanvi",
  "Sanvi",
  "Charvi",
  "Urvi",
  "Purvi",
  "Chhavi",
  "Gargi",
  "Mahima",
  "Garima",
  "Pratima",
  "Karishma",
  "Reshma",
  "Sushma",
  "Ritu",
  "Neetu",
  "Meenu",
  "Renu",
  "Tanu",
  "Manu",
  "Anu",
  "Kanak",
  "Palak",
  "Mahak",
  "Alka",
  "Usha",
  "Asha",
  "Nisha",
  "Disha",
  "Isha",
  "Trisha",
  "Manisha",
  "Varsha",
  "Harsha",
  "Akanksha",
  "Pratiksha",
  "Samiksha",
  "Deeksha",
  "Diksha",
  "Raksha",
  "Shraddha",
  "Siddhi",
  "Riddhi",
  "Nidhi",
  "Vidhi",
  "Kirti",
  "Deepti",
  "Tripti",
  "Shakti",
  "Bhakti",
  "Yukti",
  "Mukti",
  "Preeti",
  "Geeta",
  "Seeta",
  "Sunita",
  "Anita",
  "Babita",
  "Kavita",
  "Savita",
  "Namita",
  "Mamta",
  "Samta",
  "Shweta",
  "Smita",
  "Amrita",
  "Harshita",
  "Arpita",
  "Ankita",
  "Nikita",
  "Ishita",
  "Rishita",
  "Suchita",
  "Rachita",
  "Sanchita",
  "Niharika",
  "Mallika",
  "Avantika",
  "Vartika",
  "Ritika",
  "Kritika",
  "Radhika",
  "Devika",
  "Monika",
  "Kanika",
  "Priyanka",
  "Deepika",
  "Anamika",
  "Sulekha",
  "Supriya",
  "Sweta",
  "Pooja",
  "Aarti",
  "Kaveri",
  "Gayatri",
  "Lavanya",
  "Aishwarya",
  "Shreya",
  "Shilpa",
  "Kalpana",
  "Vandana",
  "Archana",
  "Sadhana",
  "Ranjana",
  "Kanchana",
];

// 350+ curated authentic Indian surnames
const SURNAMES: readonly string[] = [
  "Sharma",
  "Verma",
  "Gupta",
  "Patel",
  "Singh",
  "Kumar",
  "Yadav",
  "Jain",
  "Agarwal",
  "Agrawal",
  "Bansal",
  "Garg",
  "Goyal",
  "Mittal",
  "Singhal",
  "Jindal",
  "Kansal",
  "Goel",
  "Ahuja",
  "Arora",
  "Bhatia",
  "Chopra",
  "Dhawan",
  "Kapoor",
  "Khanna",
  "Kohli",
  "Malhotra",
  "Mehra",
  "Mehta",
  "Nanda",
  "Oberoi",
  "Puri",
  "Sethi",
  "Sood",
  "Tandon",
  "Thapar",
  "Vohra",
  "Wadhwa",
  "Anand",
  "Bahl",
  "Bajaj",
  "Bakshi",
  "Bedi",
  "Bhalla",
  "Chawla",
  "Chadha",
  "Dhingra",
  "Duggal",
  "Gandhi",
  "Gill",
  "Grewal",
  "Grover",
  "Gulati",
  "Handa",
  "Joshi",
  "Kakar",
  "Kalra",
  "Kapur",
  "Kaul",
  "Khurana",
  "Lamba",
  "Luthra",
  "Madan",
  "Mahajan",
  "Makhija",
  "Malik",
  "Monga",
  "Nagpal",
  "Narang",
  "Pahwa",
  "Passi",
  "Paul",
  "Prakash",
  "Rana",
  "Rawat",
  "Sachdeva",
  "Sahni",
  "Saini",
  "Saluja",
  "Sawhney",
  "Sehgal",
  "Seth",
  "Shukla",
  "Sikka",
  "Suri",
  "Talwar",
  "Trehan",
  "Uppal",
  "Vij",
  "Walia",
  "Kulkarni",
  "Deshmukh",
  "Deshpande",
  "Gokhale",
  "Patwardhan",
  "Chitale",
  "Apte",
  "Bhave",
  "Datar",
  "Deodhar",
  "Dixit",
  "Fadnavis",
  "Gadgil",
  "Godbole",
  "Hardikar",
  "Inamdar",
  "Jadhav",
  "Jawale",
  "Kadam",
  "Kale",
  "Kamat",
  "Kamble",
  "Karandikar",
  "Karmarkar",
  "Karve",
  "Kelkar",
  "Ketkar",
  "Khadilkar",
  "Kharat",
  "Khare",
  "Kirloskar",
  "Kothari",
  "Limaye",
  "Mahatre",
  "Mane",
  "Marathe",
  "Modak",
  "Mokashi",
  "Mule",
  "Nadkarni",
  "Natu",
  "Nene",
  "Oka",
  "Oak",
  "Padhye",
  "Paranjpe",
  "Pardeshi",
  "Patil",
  "Pawar",
  "Phadke",
  "Phatak",
  "Pitale",
  "Prabhu",
  "Puranik",
  "Rane",
  "Ranade",
  "Rao",
  "Rege",
  "Sabnis",
  "Sahasrabudhe",
  "Salunkhe",
  "Sane",
  "Sathe",
  "Savarkar",
  "Sawant",
  "Shenolikar",
  "Shinde",
  "Shirke",
  "Shroff",
  "Sohoni",
  "Sonawane",
  "Tambe",
  "Tendulkar",
  "Thakare",
  "Thakur",
  "Tilak",
  "Vaidya",
  "Vartak",
  "Wagh",
  "Waghmare",
  "Nair",
  "Menon",
  "Pillai",
  "Namboothiri",
  "Kurian",
  "Mathew",
  "Thomas",
  "Varghese",
  "Abraham",
  "Chacko",
  "George",
  "Jacob",
  "Joseph",
  "Korah",
  "Panicker",
  "Warrier",
  "Kaimal",
  "Kartha",
  "Thampi",
  "Unni",
  "Iyer",
  "Iyengar",
  "Subramanian",
  "Krishnamurthy",
  "Venkataraman",
  "Natarajan",
  "Sundaram",
  "Raghavan",
  "Ramachandran",
  "Balasubramanian",
  "Srinivasan",
  "Narayanan",
  "Viswanathan",
  "Anantharaman",
  "Chandrasekhar",
  "Gopalakrishnan",
  "Parthasarathy",
  "Rajagopal",
  "Seshadri",
  "Swaminathan",
  "Reddy",
  "Naidu",
  "Raju",
  "Chowdary",
  "Sastry",
  "Sarma",
  "Prasad",
  "Murthy",
  "Chari",
  "Varma",
  "Gowda",
  "Hegde",
  "Bhat",
  "Pai",
  "Shenoy",
  "Kini",
  "Kudva",
  "Shetty",
  "Bhandari",
  "Alva",
  "Adiga",
  "Holla",
  "Udupa",
  "Upadhyaya",
  "Karanth",
  "Achar",
  "Ballal",
  "Puranikmath",
  "Savadatti",
  "Desai",
  "Parekh",
  "Shah",
  "Modi",
  "Parikh",
  "Dave",
  "Trivedi",
  "Bhatt",
  "Pandya",
  "Vyas",
  "Raval",
  "Thakkar",
  "Patelwala",
  "Merchant",
  "Zaveri",
  "Choksi",
  "Jhaveri",
  "Dalal",
  "Mistry",
  "Panchal",
  "Solanki",
  "Chauhan",
  "Rathore",
  "Sisodia",
  "Rajput",
  "Tomar",
  "Parmar",
  "Jadeja",
  "Vaghela",
  "Chudasama",
  "Gohil",
  "Banerjee",
  "Chatterjee",
  "Mukherjee",
  "Bhattacharya",
  "Ganguly",
  "Sen",
  "Bose",
  "Ghosh",
  "Mitra",
  "Roy",
  "Sarkar",
  "Das",
  "Dutta",
  "Sengupta",
  "Chakraborty",
  "Bhowmik",
  "Biswas",
  "Guha",
  "Kar",
  "Kundu",
  "Lahiri",
  "Majumdar",
  "Mandal",
  "Nandi",
  "Pal",
  "Pramanik",
  "Ray",
  "Saha",
  "Samanta",
  "Sinha",
  "Mishra",
  "Tiwari",
  "Pandey",
  "Dubey",
  "Tripathi",
  "Chaturvedi",
  "Dwivedi",
  "Upadhyay",
  "Pathak",
  "Jha",
  "Thakurta",
  "Chaudhary",
  "Vermaiya",
  "Saxena",
  "Srivastava",
  "Asthana",
  "Bhatnagar",
  "Johari",
  "Mathur",
  "Nigam",
  "Kulshreshtha",
  "Raizada",
  "Bhargava",
  "Chaudhari",
  "Kaushik",
  "Bhardwaj",
  "Vashisht",
  "Gautam",
  "Agasti",
  "Shastri",
  "Mohanty",
  "Patnaik",
  "Pattnaik",
  "Behera",
  "Dash",
  "Sahoo",
  "Swain",
  "Tripathy",
  "Nayak",
  "Panigrahi",
  "Barik",
  "Lenka",
  "Mishro",
  "Rout",
  "Samal",
  "Biswal",
  "Gogoi",
  "Baruah",
  "Hazarika",
  "Sarma",
  "Kalita",
  "Deka",
  "Bora",
  "Saikia",
  "Choudhury",
  "Talukdar",
  "Goswami",
  "Phukan",
  "Chetia",
  "Dasgupta",
];

function createPrng(): () => number {
  let state = crypto.randomBytes(4).readUInt32LE(0) || 0x9e3779b9;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function addDaysUtc(baseDateStr: string, offsetDays: number): string {
  const [y, m, d] = baseDateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + offsetDays));
  return dt.toISOString().slice(0, 10);
}

function toMysqlTimestamp(dateStr: string, secondsOfDay: number): string {
  const hrs = Math.floor(secondsOfDay / 3600) % 24;
  const mins = Math.floor((secondsOfDay % 3600) / 60);
  const secs = secondsOfDay % 60;
  return `${dateStr} ${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function durationDays(duration: Duration): number {
  return duration === "daily" ? 1 : duration === "weekly" ? 7 : 30;
}

function shiftConflictsWithSet(
  requested: Shift,
  occupied: Set<string> | undefined,
): boolean {
  if (!occupied || occupied.size === 0) return false;
  if (occupied.has("full")) return true;
  if (requested === "full") return occupied.size > 0;
  return occupied.has(requested);
}

function canStudentBook(
  studentOcc: Map<string, Set<string>>,
  userId: number,
  dates: string[],
  shift: Shift,
  duration: Duration,
): boolean {
  for (const date of dates) {
    const existing = studentOcc.get(`${userId}:${date}`);
    if (!existing || existing.size === 0) continue;
    if (
      existing.has("full") ||
      (existing.has("first_half") && existing.has("second_half"))
    ) {
      return false;
    }
    if (shift !== "full") {
      if (existing.has(shift)) return false;
    } else if (duration !== "daily") {
      return false;
    }
  }
  return true;
}

async function flushChunks<T>(
  label: string,
  rows: T[],
  insertFn: (chunk: T[], chunkOffset: number) => Promise<void>,
): Promise<void> {
  for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
    const chunk = rows.slice(i, i + CHUNK_SIZE);
    await insertFn(chunk, i);
  }
  console.log(`   ✔ Inserted ${rows.length.toLocaleString("en-US")} ${label}.`);
}

async function run(): Promise<void> {
  // Hard Dev-Only Safety Guard
  const dbHost = (process.env.DB_HOST || "localhost").trim().toLowerCase();
  const forceDev = process.argv.includes("--force-dev");
  if (dbHost !== "localhost" && dbHost !== "127.0.0.1" && !forceDev) {
    console.error(
      `❌ ABORTED: DB_HOST is '${process.env.DB_HOST}'. seed-scale.ts only runs against localhost/127.0.0.1 unless --force-dev is explicitly passed.`,
    );
    process.exit(1);
  }

  console.log(
    `🚀 Starting clean-slate scale seed on ${dbHost}/${process.env.DB_NAME || "library_management"}...`,
  );
  const rng = createPrng();
  const conn = await pool.getConnection();

  try {
    // 1. Verify pricing_plans exist before wiping anything
    const [planRows] = await conn.query<PlanRow[]>(
      "SELECT id, name, duration_type, shift_type, price FROM pricing_plans WHERE is_active = TRUE",
    );
    if (planRows.length === 0) {
      throw new Error(
        "pricing_plans table has no active rows. Run `npm run db:seed` first.",
      );
    }
    const planByKey = new Map<string, PlanRow>();
    for (const plan of planRows) {
      planByKey.set(`${plan.duration_type}:${plan.shift_type}`, plan);
    }
    const requiredKeys = [
      "daily:full",
      "weekly:full",
      "weekly:first_half",
      "weekly:second_half",
      "monthly:full",
      "monthly:first_half",
      "monthly:second_half",
    ];
    for (const key of requiredKeys) {
      if (!planByKey.has(key)) {
        throw new Error(
          `Missing active pricing plan for ${key}. Run 'npm run db:seed' first.`,
        );
      }
    }

    const [todayRows] = await conn.query<RowDataPacket[]>(
      "SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS today",
    );
    const today = String(todayRows[0].today);
    const startDate = addDaysUtc(today, -HISTORY_DAYS);
    const totalDays = HISTORY_DAYS + FUTURE_DAYS + 1; // 1,169 days
    const timelineDates: string[] = Array.from(
      { length: totalDays },
      (_, idx) => addDaysUtc(startDate, idx),
    );
    const todayIdx = HISTORY_DAYS; // index 949

    // 2. Clean-Slate Table Reset (preserve pricing_plans)
    console.log(
      "🧹 Truncating operational tables (preserving pricing_plans)...",
    );
    await conn.query("SET FOREIGN_KEY_CHECKS = 0");
    const tablesToReset = [
      "seat_allocations",
      "subscriptions",
      "wallet_transactions",
      "maintenance_requests",
      "notices",
      "library_closures",
      "password_resets",
      "users",
      "seats",
    ];
    for (const table of tablesToReset) {
      await conn.query(`TRUNCATE TABLE \`${table}\``);
    }
    await conn.query("SET FOREIGN_KEY_CHECKS = 1");

    // 3. Pre-compute bcrypt hashes once in memory
    console.log("🔐 Pre-computing bcrypt hashes...");
    const [adminHash, managerHash, userHash] = await Promise.all([
      bcrypt.hash("Admin@123", 10),
      bcrypt.hash("Manager@123", 10),
      bcrypt.hash("User@123", 10),
    ]);

    // 4. Insert Staff Accounts (IDs 1..4)
    const staffCreatedDate = addDaysUtc(today, -950);
    const managerCreatedDate = addDaysUtc(today, -949);
    const staffRows: Array<
      [string, string, string, string, string, string, string]
    > = [
      [
        "System Admin",
        "admin@lib.com",
        adminHash,
        "admin",
        "active",
        "0.00",
        toMysqlTimestamp(staffCreatedDate, 32400),
      ],
      [
        "Manager 1",
        "manager1@lib.com",
        managerHash,
        "manager",
        "active",
        "0.00",
        toMysqlTimestamp(managerCreatedDate, 33000),
      ],
      [
        "Manager 2",
        "manager2@lib.com",
        managerHash,
        "manager",
        "active",
        "0.00",
        toMysqlTimestamp(managerCreatedDate, 33600),
      ],
      [
        "Manager 3",
        "manager3@lib.com",
        managerHash,
        "manager",
        "active",
        "0.00",
        toMysqlTimestamp(managerCreatedDate, 34200),
      ],
    ];
    const [staffRes] = await conn.query<ResultSetHeader>(
      "INSERT INTO users (name, email, password_hash, role, status, credit_balance, created_at) VALUES ?",
      [staffRows],
    );
    if (staffRes.insertId !== 1) {
      throw new Error(
        `Expected staff insertId=1 after truncate, got ${staffRes.insertId}`,
      );
    }
    console.log(
      "   ✔ Inserted 4 staff accounts (admin@lib.com + manager1..3@lib.com).",
    );

    // 5. Generate & Bulk-Insert 100,000 Unique Students
    console.log(
      `👥 Generating ${STUDENT_COUNT.toLocaleString("en-US")} realistic students...`,
    );
    const usedEmails = new Set<string>([
      "admin@lib.com",
      "manager1@lib.com",
      "manager2@lib.com",
      "manager3@lib.com",
    ]);
    const creditChoices = [90, 180, 270, 360, 450, 540];

    const studentRows: Array<
      [string, string, string, string, string, string, string]
    > = new Array(STUDENT_COUNT);
    const activeStudents: Array<{ id: number; createdDayIdx: number }> = [];
    const walletStudents: Array<{
      id: number;
      balance: number;
      createdDate: string;
    }> = [];
    const firstStudentId = 5;

    for (let i = 0; i < STUDENT_COUNT; i++) {
      const first = FIRST_NAMES[Math.floor(rng() * FIRST_NAMES.length)];
      const last = SURNAMES[Math.floor(rng() * SURNAMES.length)];
      const fullName = `${first} ${last}`;
      const baseLocal = `${first.toLowerCase()}.${last.toLowerCase()}`;

      let email = `${baseLocal}@lib.com`;
      if (usedEmails.has(email)) {
        let suffix = 2;
        while (usedEmails.has(`${baseLocal}${suffix}@lib.com`)) {
          suffix++;
        }
        email = `${baseLocal}${suffix}@lib.com`;
      }
      usedEmails.add(email);

      const statusRoll = rng();
      const status =
        statusRoll < 0.82
          ? "active"
          : statusRoll < 0.98
            ? "inactive"
            : "blacklisted";

      // Ensure early launch wave (~2,000 students in first 10 days) plus spread across all 950 days
      const createdDayIdx =
        i < 2000
          ? Math.floor(rng() * 10)
          : Math.floor(rng() * (HISTORY_DAYS + 1));
      const createdDate = timelineDates[createdDayIdx];
      const createdTs = toMysqlTimestamp(
        createdDate,
        28800 + Math.floor(rng() * 43200),
      );

      let balance = 0;
      if (status !== "blacklisted" && rng() < 0.05) {
        balance = creditChoices[Math.floor(rng() * creditChoices.length)];
      }

      const userId = firstStudentId + i;
      studentRows[i] = [
        fullName,
        email,
        userHash,
        "student",
        status,
        balance.toFixed(2),
        createdTs,
      ];

      if (status === "active") {
        activeStudents.push({ id: userId, createdDayIdx });
      }
      if (balance > 0) {
        walletStudents.push({ id: userId, balance, createdDate });
      }
    }

    await flushChunks("student users", studentRows, async (chunk, offset) => {
      const [res] = await conn.query<ResultSetHeader>(
        "INSERT INTO users (name, email, password_hash, role, status, credit_balance, created_at) VALUES ?",
        [chunk],
      );
      if (offset === 0 && res.insertId !== firstStudentId) {
        throw new Error(
          `Expected first student id=${firstStudentId}, got ${res.insertId}`,
        );
      }
    });

    // 6. Seed 150 Cubicles (C1..C150) + Maintenance Requests on 5 Offline Cubicles
    console.log(`🪑 Seeding ${SEAT_COUNT} cubicles (C1–C${SEAT_COUNT})...`);
    const seatInsertRows: Array<[string, boolean]> = [];
    const seats: SeatRow[] = [];
    for (let i = 1; i <= SEAT_COUNT; i++) {
      const identifier = `C${i}`;
      const isOp = !OFFLINE_SEAT_IDENTIFIERS.has(identifier);
      seatInsertRows.push([identifier, isOp]);
      seats.push({ id: i, seat_identifier: identifier, is_operational: isOp });
    }
    const [seatRes] = await conn.query<ResultSetHeader>(
      "INSERT INTO seats (seat_identifier, is_operational) VALUES ?",
      [seatInsertRows],
    );
    if (seatRes.insertId !== 1) {
      throw new Error(
        `Expected seat insertId=1 after truncate, got ${seatRes.insertId}`,
      );
    }

    const maintenanceDescriptions: Record<string, string> = {
      C37: "Overhead desk lamp power switch is unresponsive and needs replacement.",
      C74: "AC vent louver above cubicle drips condensation intermittently.",
      C108: "Ergonomic chair hydraulic lift is stuck at lowest height.",
      C129: "Dual power socket panel has loose wiring and no earthing.",
      C146: "Privacy partition hinge has detached on the right side.",
    };
    const resolvedDescriptions = [
      "Desk Ethernet port re-crimped and verified.",
      "Study lamp LED driver replaced.",
      "Chair armrest bolts tightened.",
      "Desk drawer latch realigned.",
      "Power strip fuse replaced and inspected.",
      "Acoustic panel felt re-glued.",
    ];
    const maintRows: Array<[number, number, string, string, string]> = [];
    const earlyActiveStudents = activeStudents.filter(
      (s) => s.createdDayIdx <= Math.max(0, todayIdx - 420),
    );
    const reporterPool =
      earlyActiveStudents.length > 0 ? earlyActiveStudents : activeStudents;
    for (const identifier of OFFLINE_SEAT_IDENTIFIERS) {
      const seatId = Number(identifier.slice(1));
      const reporter = reporterPool[Math.floor(rng() * reporterPool.length)];
      const reportDate = addDaysUtc(today, -Math.floor(rng() * 12) - 1);
      maintRows.push([
        seatId,
        reporter.id,
        maintenanceDescriptions[identifier],
        "open",
        toMysqlTimestamp(reportDate, 36000 + Math.floor(rng() * 28800)),
      ]);
    }
    for (let i = 0; i < 12; i++) {
      const seatId = 1 + Math.floor(rng() * SEAT_COUNT);
      const reporter = reporterPool[Math.floor(rng() * reporterPool.length)];
      const reportDate = addDaysUtc(today, -Math.floor(rng() * 380) - 20);
      maintRows.push([
        seatId,
        reporter.id,
        resolvedDescriptions[i % resolvedDescriptions.length],
        "resolved",
        toMysqlTimestamp(reportDate, 36000 + Math.floor(rng() * 28800)),
      ]);
    }
    await conn.query(
      "INSERT INTO maintenance_requests (seat_id, user_id, issue_description, status, created_at) VALUES ?",
      [maintRows],
    );
    console.log(
      `   ✔ Seeded ${SEAT_COUNT} cubicles (5 offline) and ${maintRows.length} maintenance requests.`,
    );

    // 7. Seed ~30 Library Closures (~26 historical + ~4 upcoming)
    console.log("📅 Seeding library closures (~26 historical, ~4 upcoming)...");
    const closureReasons = [
      "Republic Day Holiday",
      "Holi Public Holiday",
      "Quarterly Deep Sanitization",
      "Independence Day Holiday",
      "Electrical Panel Maintenance",
      "Gandhi Jayanti Holiday",
      "Diwali Festival Break",
      "Annual HVAC Servicing",
    ];
    const closedDayIndices = new Set<number>();
    const closureRows: Array<[string, string, number, string]> = [];

    // ~26 historical closures spread across [15..935]
    for (let k = 0; k < 26; k++) {
      const dayIdx = 15 + Math.floor((k * 920) / 26) + Math.floor(rng() * 8);
      if (dayIdx < todayIdx && !closedDayIndices.has(dayIdx)) {
        closedDayIndices.add(dayIdx);
        const dateStr = timelineDates[dayIdx];
        closureRows.push([
          dateStr,
          closureReasons[k % closureReasons.length],
          1,
          toMysqlTimestamp(addDaysUtc(dateStr, -14), 36000),
        ]);
      }
    }
    // ~4 upcoming closures spread across [965..1145]
    for (let k = 0; k < 4; k++) {
      const dayIdx = todayIdx + 16 + k * 45 + Math.floor(rng() * 10);
      if (dayIdx < totalDays && !closedDayIndices.has(dayIdx)) {
        closedDayIndices.add(dayIdx);
        const dateStr = timelineDates[dayIdx];
        closureRows.push([
          dateStr,
          closureReasons[(k + 2) % closureReasons.length],
          1,
          toMysqlTimestamp(today, 37800),
        ]);
      }
    }
    await conn.query(
      "INSERT INTO library_closures (closure_date, reason, created_by, created_at) VALUES ?",
      [closureRows],
    );
    console.log(`   ✔ Seeded ${closureRows.length} library closures.`);

    // 8. Generate Conflict-Free Subscriptions & Allocations Across the 1,169-Day Timeline
    console.log(
      "📚 Generating 3.2-year conflict-free subscriptions and allocations...",
    );

    // Group active students by earliest day index for O(1) prefix sampling
    activeStudents.sort((a, b) => a.createdDayIdx - b.createdDayIdx);
    const eligiblePrefixEnd = new Int32Array(totalDays);
    let ptr = 0;
    for (let d = 0; d < totalDays; d++) {
      while (
        ptr < activeStudents.length &&
        activeStudents[ptr].createdDayIdx <= d
      ) {
        ptr++;
      }
      eligiblePrefixEnd[d] = ptr;
    }

    // In-memory occupancy trackers keyed by `${seatId}:${YYYY-MM-DD}` and `${userId}:${YYYY-MM-DD}`
    const seatOccupancy = new Map<string, Set<string>>();
    const studentOccupancy = new Map<string, Set<string>>();

    const resolveSchedule = (
      startIdx: number,
      duration: Duration,
    ): {
      endIdx: number;
      allocationIndices: number[];
      allocationDates: string[];
    } | null => {
      if (closedDayIndices.has(startIdx)) return null;
      const needed = durationDays(duration);
      const allocationIndices: number[] = [];
      const allocationDates: string[] = [];
      let cursor = startIdx;
      while (allocationIndices.length < needed) {
        if (cursor >= totalDays) return null;
        if (!closedDayIndices.has(cursor)) {
          allocationIndices.push(cursor);
          allocationDates.push(timelineDates[cursor]);
        }
        cursor++;
      }
      return {
        endIdx: allocationIndices[allocationIndices.length - 1],
        allocationIndices,
        allocationDates,
      };
    };

    const subscriptionRows: Array<
      [number, number, number, string, string, Shift, string, string, string]
    > = [];
    const allocationRows: Array<[number, number, string, Shift]> = [];

    for (let dayIdx = 0; dayIdx < totalDays; dayIdx++) {
      if (closedDayIndices.has(dayIdx)) continue;

      const eligibleStudentCount = eligiblePrefixEnd[dayIdx];
      if (eligibleStudentCount === 0) continue;

      const dateStr = timelineDates[dayIdx];
      // Offline seats remain idle for current/future dates; historical dates can use all 150
      const candidateSeats =
        dayIdx >= todayIdx ? seats.filter((s) => s.is_operational) : seats;

      let occupiedSeatsToday = 0;
      const freeFullSeats: SeatRow[] = [];
      const partialSeats: Array<{ seat: SeatRow; freeHalf: Shift }> = [];

      for (const seat of candidateSeats) {
        const occ = seatOccupancy.get(`${seat.id}:${dateStr}`);
        if (!occ || occ.size === 0) {
          freeFullSeats.push(seat);
        } else {
          occupiedSeatsToday++;
          if (!occ.has("full")) {
            if (occ.has("first_half") && !occ.has("second_half")) {
              partialSeats.push({ seat, freeHalf: "second_half" });
            } else if (occ.has("second_half") && !occ.has("first_half")) {
              partialSeats.push({ seat, freeHalf: "first_half" });
            }
          }
        }
      }

      const targetRate = 0.65 + rng() * 0.1; // ~65%-75% occupancy
      const targetOccupied = Math.floor(candidateSeats.length * targetRate);
      if (occupiedSeatsToday >= targetOccupied) continue;

      // Shuffle free seats slightly for realistic distribution across C1..C150
      for (let i = freeFullSeats.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [freeFullSeats[i], freeFullSeats[j]] = [
          freeFullSeats[j],
          freeFullSeats[i],
        ];
      }

      // First optionally fill some complementary half-shift openings (paired desk sharing)
      for (const { seat, freeHalf } of partialSeats) {
        if (rng() > 0.45) continue;
        const duration: Duration = rng() < 0.35 ? "monthly" : "weekly";
        const sched = resolveSchedule(dayIdx, duration);
        if (!sched) continue;

        const seatFree = sched.allocationDates.every(
          (d) =>
            !shiftConflictsWithSet(
              freeHalf,
              seatOccupancy.get(`${seat.id}:${d}`),
            ),
        );
        if (!seatFree) continue;

        let chosenStudent: { id: number; createdDayIdx: number } | null = null;
        for (let tries = 0; tries < 15; tries++) {
          const st = activeStudents[Math.floor(rng() * eligibleStudentCount)];
          if (
            canStudentBook(
              studentOccupancy,
              st.id,
              sched.allocationDates,
              freeHalf,
              duration,
            )
          ) {
            chosenStudent = st;
            break;
          }
        }
        if (chosenStudent === null) continue;

        const plan = planByKey.get(`${duration}:${freeHalf}`)!;
        const subscriptionId = subscriptionRows.length + 1;
        const createdDayIdx = Math.max(
          chosenStudent.createdDayIdx,
          dayIdx - (rng() < 0.4 ? 1 : 0),
        );
        const createdDate = timelineDates[createdDayIdx];
        subscriptionRows.push([
          chosenStudent.id,
          seat.id,
          plan.id,
          dateStr,
          timelineDates[sched.endIdx],
          freeHalf,
          "completed",
          Number(plan.price).toFixed(2),
          toMysqlTimestamp(createdDate, 32400 + Math.floor(rng() * 36000)),
        ]);

        for (const allocDate of sched.allocationDates) {
          allocationRows.push([seat.id, subscriptionId, allocDate, freeHalf]);
          const seatKey = `${seat.id}:${allocDate}`;
          let sSet = seatOccupancy.get(seatKey);
          if (!sSet) {
            sSet = new Set();
            seatOccupancy.set(seatKey, sSet);
          }
          sSet.add(freeHalf);

          const stuKey = `${chosenStudent.id}:${allocDate}`;
          let uSet = studentOccupancy.get(stuKey);
          if (!uSet) {
            uSet = new Set();
            studentOccupancy.set(stuKey, uSet);
          }
          uSet.add(freeHalf);
        }
      }

      // Fill empty cubicles up to targetOccupied
      for (const seat of freeFullSeats) {
        if (occupiedSeatsToday >= targetOccupied) break;

        // Weighted duration & shift selection
        const durRoll = rng();
        let duration: Duration =
          durRoll < 0.3 ? "monthly" : durRoll < 0.72 ? "weekly" : "daily";

        const shiftRoll = rng();
        let shift: Shift =
          duration === "daily"
            ? "full"
            : shiftRoll < 0.5
              ? "full"
              : shiftRoll < 0.75
                ? "first_half"
                : "second_half";

        let sched = resolveSchedule(dayIdx, duration);
        if (!sched) {
          duration = "weekly";
          sched = resolveSchedule(dayIdx, duration);
          if (!sched) {
            duration = "daily";
            shift = "full";
            sched = resolveSchedule(dayIdx, duration);
          }
        }
        if (!sched) continue;

        // If multi-day duration collides with an existing future reservation on this seat, fall back to daily
        let seatClear = sched.allocationDates.every(
          (d) =>
            !shiftConflictsWithSet(shift, seatOccupancy.get(`${seat.id}:${d}`)),
        );
        if (!seatClear && duration !== "daily") {
          duration = "daily";
          shift = "full";
          sched = resolveSchedule(dayIdx, duration);
          seatClear = Boolean(
            sched &&
            sched.allocationDates.every(
              (d) =>
                !shiftConflictsWithSet(
                  shift,
                  seatOccupancy.get(`${seat.id}:${d}`),
                ),
            ),
          );
        }
        if (!seatClear || !sched) continue;

        let chosenStudent: { id: number; createdDayIdx: number } | null = null;
        for (let tries = 0; tries < 20; tries++) {
          const st = activeStudents[Math.floor(rng() * eligibleStudentCount)];
          if (
            canStudentBook(
              studentOccupancy,
              st.id,
              sched.allocationDates,
              shift,
              duration,
            )
          ) {
            chosenStudent = st;
            break;
          }
        }
        if (chosenStudent === null) continue;

        const plan = planByKey.get(`${duration}:${shift}`)!;
        const subscriptionId = subscriptionRows.length + 1;
        const createdDayIdx = Math.max(
          chosenStudent.createdDayIdx,
          dayIdx - (rng() < 0.45 ? 1 : 0),
        );
        const createdDate = timelineDates[createdDayIdx];

        subscriptionRows.push([
          chosenStudent.id,
          seat.id,
          plan.id,
          dateStr,
          timelineDates[sched.endIdx],
          shift,
          "completed",
          Number(plan.price).toFixed(2),
          toMysqlTimestamp(createdDate, 32400 + Math.floor(rng() * 36000)),
        ]);

        for (const allocDate of sched.allocationDates) {
          allocationRows.push([seat.id, subscriptionId, allocDate, shift]);
          const seatKey = `${seat.id}:${allocDate}`;
          let sSet = seatOccupancy.get(seatKey);
          if (!sSet) {
            sSet = new Set();
            seatOccupancy.set(seatKey, sSet);
          }
          sSet.add(shift);

          const stuKey = `${chosenStudent.id}:${allocDate}`;
          let uSet = studentOccupancy.get(stuKey);
          if (!uSet) {
            uSet = new Set();
            studentOccupancy.set(stuKey, uSet);
          }
          uSet.add(shift);
        }

        occupiedSeatsToday++;
      }
    }

    await flushChunks(
      "subscriptions",
      subscriptionRows,
      async (chunk, offset) => {
        const expectedFirstId = offset + 1;
        const [res] = await conn.query<ResultSetHeader>(
          `INSERT INTO subscriptions
           (user_id, seat_id, pricing_plan_id, start_date, end_date, shift, payment_status, amount_paid, created_at)
         VALUES ?`,
          [chunk],
        );
        if (res.insertId !== expectedFirstId) {
          throw new Error(
            `Expected subscription batch insertId=${expectedFirstId}, got ${res.insertId}`,
          );
        }
      },
    );

    await flushChunks("seat_allocations", allocationRows, async (chunk) => {
      await conn.query(
        "INSERT INTO seat_allocations (seat_id, subscription_id, allocation_date, shift) VALUES ?",
        [chunk],
      );
    });

    // 9. Wallet Transactions for students holding credit balances
    console.log("💳 Generating wallet transactions...");
    const walletTxRows: Array<
      [number, string, string, string, string, string]
    > = [];
    for (let i = 0; i < walletStudents.length; i++) {
      const ws = walletStudents[i];
      const txDate = addDaysUtc(today, -Math.floor(rng() * 90) - 1);
      const boundedDate = txDate < ws.createdDate ? ws.createdDate : txDate;

      if (i < 45) {
        // Include pending payout requests alongside credit history for operations queue
        const rawPayoutDate = addDaysUtc(today, -Math.floor(rng() * 5));
        const payoutDate =
          rawPayoutDate < boundedDate ? boundedDate : rawPayoutDate;
        walletTxRows.push([
          ws.id,
          (ws.balance + 180).toFixed(2),
          "closure_credit",
          "completed",
          "Wallet credit from scheduled facility closure",
          toMysqlTimestamp(boundedDate, 36000),
        ]);
        walletTxRows.push([
          ws.id,
          "180.00",
          "refund_payout",
          "pending_payout",
          "Refund payout request of 180.00 awaiting cash/UPI settlement",
          toMysqlTimestamp(payoutDate, 43200),
        ]);
      } else {
        walletTxRows.push([
          ws.id,
          ws.balance.toFixed(2),
          "closure_credit",
          "completed",
          "Wallet credit from library closure adjustment",
          toMysqlTimestamp(boundedDate, 39600),
        ]);
      }
    }
    await flushChunks("wallet transactions", walletTxRows, async (chunk) => {
      await conn.query(
        "INSERT INTO wallet_transactions (user_id, amount, type, status, description, created_at) VALUES ?",
        [chunk],
      );
    });

    // 10. Seed 15 Realistic Notices
    console.log("📢 Seeding 15 notices...");
    const noticeRows: Array<[string, string, number | null, number, string]> = [
      [
        "Extended Exam Reading Hours",
        "Study hall stays open until 10:00 PM for Weekly Second Half subscribers this month.",
        null,
        1,
        toMysqlTimestamp(addDaysUtc(today, -25), 34200),
      ],
      [
        "Quiet Zone Etiquette Reminder",
        "Please keep phones on silent mode and use headphones for video lectures.",
        null,
        1,
        toMysqlTimestamp(addDaysUtc(today, -20), 36000),
      ],
      [
        "High-Speed Fiber Upgrade Complete",
        "Dual-band Wi-Fi access points have been upgraded across all study bays.",
        null,
        1,
        toMysqlTimestamp(addDaysUtc(today, -16), 37800),
      ],
      [
        "Cubicle Desk Cleanliness Policy",
        "Kindly clear personal water bottles and stationery before ending your shift.",
        null,
        1,
        toMysqlTimestamp(addDaysUtc(today, -12), 39600),
      ],
      [
        "Upcoming Facility Closure Schedule",
        "Review highlighted red dates on the booking calendar before selecting pass start dates.",
        null,
        1,
        toMysqlTimestamp(addDaysUtc(today, -9), 41400),
      ],
      [
        "Power Backup Check Completed",
        "UPS backup circuits across cubicles C1 through C150 passed full load inspection.",
        null,
        1,
        toMysqlTimestamp(addDaysUtc(today, -7), 43200),
      ],
      [
        "Wallet Credit Auto-Deduction",
        "Unused closure credits can be applied directly at checkout or requested as cash/UPI payouts.",
        null,
        1,
        toMysqlTimestamp(addDaysUtc(today, -5), 45000),
      ],
      [
        "Self-Service Cubicle Switching",
        "Use Change Seat on any active or upcoming pass to switch to another free cubicle.",
        null,
        1,
        toMysqlTimestamp(addDaysUtc(today, -3), 46800),
      ],
      [
        "Drinking Water Station Sanitised",
        "RO drinking water dispenser near Bay B has been serviced and certified.",
        null,
        1,
        toMysqlTimestamp(addDaysUtc(today, -2), 48600),
      ],
      [
        "Evening Shift Entry Guidelines",
        "Second Half access begins promptly at 02:00 PM; carry your student ID card.",
        null,
        1,
        toMysqlTimestamp(addDaysUtc(today, -1), 50400),
      ],
    ];
    for (let i = 0; i < 5; i++) {
      const targetStudent = activeStudents[i * 17];
      noticeRows.push([
        `Personal Account Notice #${i + 1}`,
        "Your study pass renewal window and wallet ledger have been updated.",
        targetStudent.id,
        1,
        toMysqlTimestamp(today, 36000 + i * 900),
      ]);
    }
    await conn.query(
      "INSERT INTO notices (title, content, target_user_id, created_by, created_at) VALUES ?",
      [noticeRows],
    );
    console.log(`   ✔ Seeded ${noticeRows.length} notices.`);

    // 11. Print Authoritative Final Row Counts
    const tablesForSummary = [
      "users",
      "seats",
      "pricing_plans",
      "library_closures",
      "subscriptions",
      "seat_allocations",
      "wallet_transactions",
      "maintenance_requests",
      "notices",
      "password_resets",
    ];
    console.log("\n📊 Final Database Row Counts:");
    for (const table of tablesForSummary) {
      const [[countRow]] = await conn.query<
        (RowDataPacket & { cnt: number })[]
      >(`SELECT COUNT(*) AS cnt FROM \`${table}\``);
      console.log(
        `   - ${table.padEnd(22)} ${Number(countRow.cnt).toLocaleString("en-US")}`,
      );
    }
    console.log("\n✅ Clean-slate scale seed completed successfully.");
  } finally {
    conn.release();
    await pool.end();
  }
}

run().catch((error: unknown) => {
  console.error("❌ Scale seed failed:", error);
  process.exit(1);
});
