// Run this ONCE to add email addresses to existing mentors
// Usage: node server/add-emails.js

const { connectDB } = require('./database');
const { Mentor } = require('./models');

const mentorEmails = {
  'Abhilash': 'harshavardhini.j@adityauniversity.in',
  'P.Rambabu': 'rambabutirumala@adityauniversity.in',
  'G.Kishore': 'kishore.g@adityauniversity.in',
  'P.Gangababu': 'gangababu.p@adityauniversity.in',
  'P.Manikanta': 'manikanta.p@adityauniversity.in',
  'S.Sathish': 'satish.s@adityauniversity.in',
  'MUTYALABABU': 'mutyalababuk@adityauniversity.in',
  'SAMPATH': 'sampath.r@adityauniversity.in',
  'SRILEKHA': 'Srilekha.p@adityauniversity.in',
  'Y.Vasanth': 'vasanthyenuganti@adityauniversity.in',
  'J.Mounika': 'mounikaj@adityauniversity.in',
  'B.Venkata.Krishna': 'bvkrishna@aec.edu.in',
  'K.Nanda.Kumar': 'nandakumark@adityauniversity.in',
  'L.Sathish': 'satishl@adityauniversity.in',
  'Gangadhar': 'gangadharthotakura@adityauniversity.in',
  'B.Hanumanthu': 'hanumanthubuddha@adityauniversity.in',
  'M.Madhu.Kumar': 'madhukumar.m@adityauniversity.in',
  'V.Girish': 'girishv@adityauniversity.in',
  'S.Durga.Prasad': 'durgaprasad.setti@adityauniversity.in',
  'P.Bobby': 'bobypamarthi@adityauniversity.in',
  'Seeta.Mahalakshmi': 'Veerababu.torati@aec.edu.in',
  'Bobby.Kiran': 'bobbykiran.madiki@aec.edu.in'
};

async function addEmails() {
  await connectDB();
  console.log('Adding emails to mentors...\n');

  let updated = 0, notFound = 0;
  for (const [loginId, email] of Object.entries(mentorEmails)) {
    const result = await Mentor.updateOne(
      { login_id: loginId },
      { $set: { email: email.toLowerCase().trim() } }
    );
    if (result.modifiedCount > 0) {
      console.log(`  ✓ ${loginId} → ${email}`);
      updated++;
    } else {
      // Try matching by name
      const byName = await Mentor.updateOne(
        { login_id: { $regex: new RegExp('^' + loginId.replace(/\./g, '\\.?'), 'i') } },
        { $set: { email: email.toLowerCase().trim() } }
      );
      if (byName.modifiedCount > 0) {
        console.log(`  ✓ ${loginId} → ${email} (matched by regex)`);
        updated++;
      } else {
        console.log(`  ✗ ${loginId} — NOT FOUND`);
        notFound++;
      }
    }
  }

  // Check for mentors without email
  const noEmail = await Mentor.find({ $or: [{ email: null }, { email: '' }, { email: { $exists: false } }] }).lean();
  if (noEmail.length > 0) {
    console.log(`\n  ⚠ Mentors without email:`);
    noEmail.forEach(m => console.log(`    - ${m.login_id} (${m.name})`));
  }

  console.log(`\nDone. Updated: ${updated}, Not found: ${notFound}`);
  process.exit(0);
}

addEmails().catch(err => { console.error(err); process.exit(1); });
