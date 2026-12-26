require('dotenv').config();

const settings = {
  packname: 'Clareon',
  author: '‎',
  botName: "Clareon",
  botOwner: 'Professor', // Your name
  ownerNumber: process.env.CLAREON_OWNER_NUMBER || '919876543210',
  giphyApiKey: process.env.CLAREON_GIPHY_API_KEY || process.env.GIPHY_API_KEY || '',
  commandMode: "private",
  maxStoreMessages: 20, 
  storeWriteInterval: 10000,
  description: "WhatsApp number verification and admin-managed project features.",
  version: "3.0.8",
  updateZipUrl: process.env.CLAREON_UPDATE_URL || '',
  // Media API configuration for optional legacy commands.
  mediaApiUrl: process.env.CLAREON_MEDIA_API_URL || process.env.MEDIA_API_URL || process.env.KNIGHT_API_URL || 'https://knightbotapi.stream',
  mediaApiKey: process.env.CLAREON_MEDIA_API_KEY || process.env.MEDIA_API_KEY || process.env.KNIGHT_API_KEY || 'knight',
  princeApiUrl: process.env.PRINCE_API_URL || 'https://api.princetechn.com',
  princeApiKey: process.env.PRINCE_API_KEY || 'prince',
};

module.exports = settings;
