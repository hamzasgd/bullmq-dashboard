// Single-job and whole-queue operations (retry, remove, promote, pause,
// resume, clean, empty). These go through BullMQ's Queue so its Lua scripts
// keep the queue's internal structures consistent.

export const actionMethods = {
    async getJob(connectionId, queueName, config, jobId) {
        const queue = await this.getQueue(connectionId, queueName, config);
        const job = await queue.getJob(jobId);

        if (!job) {
            throw new Error('Job not found');
        }

        return {
            id: job.id,
            name: job.name,
            data: job.data,
            opts: job.opts,
            progress: job.progress,
            returnvalue: job.returnvalue,
            attemptsMade: job.attemptsMade,
            failedReason: job.failedReason,
            stacktrace: job.stacktrace,
            timestamp: job.timestamp,
            finishedOn: job.finishedOn,
            processedOn: job.processedOn,
            delay: job.delay,
        };
    },

    async promoteJob(connectionId, queueName, config, jobId) {
        const queue = await this.getQueue(connectionId, queueName, config);
        const job = await queue.getJob(jobId);

        if (!job) {
            throw new Error('Job not found');
        }

        await job.promote();
        return { success: true };
    },

    async pauseQueue(connectionId, queueName, config) {
        const queue = await this.getQueue(connectionId, queueName, config);
        await queue.pause();
        return { success: true };
    },

    async resumeQueue(connectionId, queueName, config) {
        const queue = await this.getQueue(connectionId, queueName, config);
        await queue.resume();
        return { success: true };
    },

    async cleanQueue(connectionId, queueName, config, grace = 0, limit = 0, type = 'completed') {
        const queue = await this.getQueue(connectionId, queueName, config);

        // If limit is 0, clean all jobs by looping
        if (limit === 0) {
            let totalCleaned = 0;
            let cleaned;

            do {
                // Clean in batches of 1000
                cleaned = await queue.clean(grace, 1000, type);
                totalCleaned += cleaned.length;

                // If we cleaned less than 1000, we're done
                if (cleaned.length < 1000) {
                    break;
                }

                // Small delay to prevent blocking event loop too long
                await new Promise(resolve => setTimeout(resolve, 10));
            } while (cleaned.length > 0);

            return { success: true, cleaned: totalCleaned };
        } else {
            // Clean with specific limit
            const jobs = await queue.clean(grace, limit, type);
            return { success: true, cleaned: jobs.length };
        }
    },

    async emptyQueue(connectionId, queueName, config) {
        const queue = await this.getQueue(connectionId, queueName, config);
        await queue.drain();
        return { success: true };
    },
};
