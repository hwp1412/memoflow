'use strict';

function getPdfViewer(view) {
  return view?.viewer?.child?.pdfViewer
    || view?.viewer?.pdfViewer
    || view?.pdfViewer
    || null;
}

function getPdfDocument(view) {
  return getPdfViewer(view)?.pdfDocument
    || view?.viewer?.child?.pdfDocument
    || view?.viewer?.pdfDocument
    || null;
}

function getPdfEventBus(view) {
  return view?.viewer?.child?.eventBus
    || view?.viewer?.eventBus
    || getPdfViewer(view)?.eventBus
    || null;
}

function currentPageNumber(view) {
  const viewer = getPdfViewer(view);
  const page = Number(viewer?.currentPageNumber || viewer?._location?.pageNumber);
  return page > 0 ? page : null;
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function shouldPersistReadPoint({
  currentPage,
  storedReadPoint = null,
  pageStart = null,
  pageEnd = null,
  totalPages = null,
} = {}) {
  const page = positiveInt(currentPage);
  if (!page) return false;
  if (page === Number(storedReadPoint)) return false;

  const start = positiveInt(pageStart);
  const end = positiveInt(pageEnd);
  if (start && end && end >= start && (page < start || page > end)) {
    return false;
  }

  const total = positiveInt(totalPages);
  if (total && page > total) {
    return false;
  }
  return true;
}

module.exports = {
  getPdfViewer,
  getPdfDocument,
  getPdfEventBus,
  currentPageNumber,
  shouldPersistReadPoint,
};
