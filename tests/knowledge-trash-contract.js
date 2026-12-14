'use strict';

// Contract for the knowledge recycle bin: deletion must back up the files,
// keep the card/book recoverable, and only purge after an explicit action.

const assert = require('node:assert/strict');
const path = require('node:path');

const { createTempDir } = require('./lib/temp-dir');
const appRoot = path.resolve(__dirname, '..');
const { RepositoryManager } = require(path.join(appRoot, 'repositories', 'manager'));

const temp = createTempDir('taskhive-knowledge-trash-contract-');
const repo = new RepositoryManager(temp, 'knowledge');
const alpha = repo.createCard({ title: 'Alpha', content: 'alpha content' });
const beta = repo.createCard({ title: 'Beta', content: 'beta content' });
repo.reviewCard(alpha.id, 'approve');
repo.reviewCard(beta.id, 'approve');
repo.setCardCategory(alpha.id, 'Book');
repo.setCardCategory(beta.id, 'Book');
repo.setBookMeta('Book', { color: '#333333' });

const deletedCard = repo.deleteCard(alpha.id);
assert.equal(deletedCard.deleted, true);
assert.equal(repo.listCards('').some((card) => card.id === alpha.id), false);
assert.equal(repo.listTrash().some((item) => item.id === deletedCard.trashId), true);
repo.restoreTrash(deletedCard.trashId);
assert.equal(repo.listCards('').some((card) => card.id === alpha.id), true);

const deletedBook = repo.deleteBook('Book', [alpha.id, beta.id]);
assert.equal(deletedBook.deleted, true);
assert.equal(deletedBook.moved, 2);
assert.equal(repo.cardsState().cards.some((card) => card.id === alpha.id || card.id === beta.id), false);
assert.equal(repo.listTrash().some((item) => item.id === deletedBook.trashId && item.kind === 'book'), true);
repo.restoreTrash(deletedBook.trashId);
assert.equal(repo.cardsState().cards.some((card) => card.id === alpha.id && card.category === 'Book'), true);
assert.equal(repo.cardsState().cards.some((card) => card.id === beta.id && card.category === 'Book'), true);
assert.deepEqual(repo.booksState().books.Book, { color: '#333333' });

const purgeCard = repo.createCard({ title: 'Purge', content: 'purge content' });
const purged = repo.deleteCard(purgeCard.id);
assert.equal(repo.listTrash().some((item) => item.id === purged.trashId), true);
repo.purgeTrash(purged.trashId);
assert.equal(repo.listTrash().some((item) => item.id === purged.trashId), false);

const batchA = repo.createCard({ title: 'Batch A', content: 'batch alpha' });
const batchB = repo.createCard({ title: 'Batch B', content: 'batch beta' });
repo.reviewCard(batchA.id, 'approve');
repo.reviewCard(batchB.id, 'approve');
const batchDeleted = repo.deleteCards([batchA.id, batchB.id]);
assert.equal(batchDeleted.moved, 2);
assert.equal(repo.listCards('').some((card) => card.id === batchA.id || card.id === batchB.id), false);
assert.equal(repo.listTrash().some((item) => item.id === batchDeleted.trashId && item.kind === 'cards'), true);
repo.restoreTrash(batchDeleted.trashId);
assert.equal(repo.listCards('').some((card) => card.id === batchA.id), true);
assert.equal(repo.listCards('').some((card) => card.id === batchB.id), true);

console.log('knowledge trash contract passed');
