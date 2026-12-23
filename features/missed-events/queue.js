// Keeps the open parts of a catch-up until they are done, also across restarts.
'use strict';

class SavedQueue {
    // The items must be plain data.
    constructor(state, key) {
        this.state = state;
        this.key = key;
        this.items = state.get(key) ?? [];
    }

    add(...items) {
        if (!items.length) return;
        this.items.push(...items);
        this.save();
    }

    clear() {
        this.items = [];
        this.save();
    }

    // Runs the work for one item after the other. An item stays until its work succeeds, and save() keeps changes that
    // the work makes to it meanwhile. The result false ends the run and keeps the item.
    async run(work) {
        while (this.items.length) {
            const [item] = this.items;
            if (await work(item, () => this.save()) === false) return;
            this.items.shift();
            this.save();
        }
    }

    save() { void this.state.set(this.key, this.items.length ? this.items : null); }
}

module.exports = { SavedQueue };
