import mongoose from 'mongoose';
import dotenv from 'dotenv';
import Form16Record from '../models/Form16Record.js';

dotenv.config();

/**
 * Idempotent migration script to ensure the `form16_records` collection and
 * its indexes exist in MongoDB.
 */
async function runMigration() {
  try {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log('✅ Connected to MongoDB');

    await Form16Record.createCollection();
    await Form16Record.syncIndexes();

    const indexes = await Form16Record.collection.indexes();
    console.log('✅ form16_records collection and indexes synced:', indexes.map(i => i.name));
  } catch (error) {
    console.error('❌ Migration failed:', error);
    process.exitCode = 1;
  } finally {
    await mongoose.connection.close();
  }
}

runMigration();
