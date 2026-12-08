// Vercel serverless function: GET /api/ping
// Lets the page know a server is available and whether it asks for an access code.
module.exports = (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ ok: true, locked: !!process.env.ACCESS_KEY });
};
