// Errors whose messages are written for the member, Officer or Admin who caused them.
'use strict';

class InviteError extends Error {
    constructor(message, options) {
        super(message, options);
        this.name = 'InviteError';
    }
}

// A case or join changed after a reviewer opened it, so the decision is not saved.
class ReviewConflict extends InviteError {
    constructor(message, options) {
        super(message, options);
        this.name = 'ReviewConflict';
    }
}

module.exports = { InviteError, ReviewConflict };
