import { Session } from '../models/Session.js';
import { User } from '../models/User.js';
import { PointsSystem } from './PointsSystem.js';

export class SchedulingService {
    static MIN_CANCEL_NOTICE_HOURS = 24;
    static CANCELLATION_PENALTY = 50;
    static FREE_SESSION_TUTOR_BONUS = 50;

    static getSessionPointAmount(session) {
        return session.pointCost !== undefined && session.pointCost !== null
            ? session.pointCost
            : 0;
    }

    static hoursUntilSession(session) {
        const scheduledTime = new Date(session.scheduledTime);
        return (scheduledTime.getTime() - Date.now()) / (1000 * 60 * 60);
    }

    static canCancelSession(session) {
        return SchedulingService.hoursUntilSession(session) >= SchedulingService.MIN_CANCEL_NOTICE_HOURS;
    }

    static async applyPenalty(userId, amount) {
        try {
            if (amount <= 0) {
                return {
                    success: true,
                    error: null
                };
            }

            const user = await User.findById(userId);
            if (!user) {
                return {
                    success: false,
                    error: 'User not found'
                };
            }

            const success = await User.updatePointsBalance(userId, user.pointsBalance - amount);
            return {
                success,
                error: success ? null : 'Failed to apply cancellation penalty'
            };
        } catch (error) {
            return {
                success: false,
                error: error.message || 'Failed to apply cancellation penalty'
            };
        }
    }

    static async bookSession(tuteeId, tutorId, skillId, scheduledTime, pointCost = 10) {
        try {
            const cost = pointCost !== undefined && pointCost !== null ? pointCost : 10;

            const hasConflict = await Session.hasTimeConflict(tutorId, scheduledTime);
            if (hasConflict) {
                return {
                    success: false,
                    session: null,
                    error: 'Tutor is already booked at this time'
                };
            }

            const tutor = await User.findById(tutorId);
            if (!tutor || !tutor.isTutor) {
                return {
                    success: false,
                    session: null,
                    error: 'Invalid tutor'
                };
            }

            const tutee = await User.findById(tuteeId);
            if (!tutee) {
                return {
                    success: false,
                    session: null,
                    error: 'Invalid tutee'
                };
            }

            if (cost > 0 && tutee.pointsBalance < cost) {
                return {
                    success: false,
                    session: null,
                    error: `Insufficient points. Required: ${cost}, Available: ${tutee.pointsBalance}`
                };
            }

            if (cost > 0) {
                const reservationResult = await PointsSystem.deductPoints(tuteeId, cost);
                if (!reservationResult.success) {
                    return {
                        success: false,
                        session: null,
                        error: reservationResult.error || 'Failed to reserve points for this session'
                    };
                }
            }

            try {
                const session = await Session.create({
                    tutorId,
                    tuteeId,
                    skillId,
                    status: 'requested',
                    scheduledTime: scheduledTime.toISOString(),
                    pointCost: cost
                });

                return {
                    success: true,
                    session: session.toJSON(),
                    message: cost > 0
                        ? `Session booked successfully. ${cost} points have been reserved for this session.`
                        : 'Session booked successfully.',
                    error: null
                };
            } catch (createError) {
                if (cost > 0) {
                    const refundResult = await PointsSystem.addPoints(tuteeId, cost);
                    if (!refundResult.success) {
                        console.error('Failed to refund reserved points after booking error:', refundResult.error);
                    }
                }

                return {
                    success: false,
                    session: null,
                    error: createError.message || 'Failed to book session'
                };
            }
        } catch (error) {
            return {
                success: false,
                session: null,
                error: error.message || 'Failed to book session'
            };
        }
    }

    static async acceptSession(sessionId, tutorId) {
        try {
            const session = await Session.findById(sessionId);
            if (!session) {
                return {
                    success: false,
                    session: null,
                    error: 'Session not found'
                };
            }

            if (session.tutorId !== tutorId) {
                return {
                    success: false,
                    session: null,
                    error: 'Unauthorized'
                };
            }

            if (session.status !== 'requested') {
                return {
                    success: false,
                    session: null,
                    error: 'Session cannot be accepted in current status'
                };
            }

            const scheduledTime = new Date(session.scheduledTime);
            const hasConflict = await Session.hasTimeConflict(tutorId, scheduledTime, sessionId);
            if (hasConflict) {
                return {
                    success: false,
                    session: null,
                    error: 'Time conflict detected'
                };
            }

            const updatedSession = await Session.updateStatus(sessionId, 'scheduled');

            return {
                success: true,
                session: updatedSession ? updatedSession.toJSON() : null,
                error: null
            };
        } catch (error) {
            return {
                success: false,
                session: null,
                error: error.message || 'Failed to accept session'
            };
        }
    }

    static async completeSession(sessionId, userId) {
        try {
            const session = await Session.findById(sessionId);
            if (!session) {
                return {
                    success: false,
                    session: null,
                    error: 'Session not found'
                };
            }

            if (session.tutorId !== userId && session.tuteeId !== userId) {
                return {
                    success: false,
                    session: null,
                    error: 'Unauthorized'
                };
            }

            if (session.status !== 'scheduled') {
                return {
                    success: false,
                    session: null,
                    error: 'Session cannot be completed in current status'
                };
            }

            const isTutor = session.tutorId === userId;
            const updates = {};
            if (isTutor) {
                updates.tutor_confirmed = true;
            } else {
                updates.tutee_confirmed = true;
            }

            const willBeComplete = (isTutor || session.tutorConfirmed) && (!isTutor || session.tuteeConfirmed);

            if (!willBeComplete) {
                const updatedSession = await Session.updateStatus(sessionId, session.status, updates);
                return {
                    success: true,
                    session: updatedSession ? updatedSession.toJSON() : null,
                    message: 'Confirmation received. Waiting for other party to confirm.',
                    error: null
                };
            }

            const pointsAmount = SchedulingService.getSessionPointAmount(session);
            let rewardApplied = false;

            if (pointsAmount > 0) {
                const payoutResult = await PointsSystem.addPoints(session.tutorId, pointsAmount);
                if (!payoutResult.success) {
                    return {
                        success: false,
                        session: null,
                        error: payoutResult.error || 'Failed to release reserved points'
                    };
                }
                rewardApplied = true;
            } else {
                const bonusResult = await PointsSystem.addPoints(
                    session.tutorId,
                    SchedulingService.FREE_SESSION_TUTOR_BONUS
                );

                if (!bonusResult.success) {
                    console.error('Failed to add bonus points for free session:', bonusResult.error);
                } else {
                    rewardApplied = true;
                }
            }

            try {
                const updatedSession = await Session.updateStatus(sessionId, 'completed', {
                    ...updates,
                    tutor_confirmed: true,
                    tutee_confirmed: true
                });

                const completionMessage = pointsAmount > 0
                    ? 'Session completed successfully. Reserved points have been released to the tutor.'
                    : `Session completed successfully. Tutor received ${SchedulingService.FREE_SESSION_TUTOR_BONUS} bonus points for the free session.`;

                return {
                    success: true,
                    session: updatedSession ? updatedSession.toJSON() : null,
                    message: completionMessage,
                    error: null
                };
            } catch (updateError) {
                if (rewardApplied) {
                    const rollbackAmount = pointsAmount > 0
                        ? pointsAmount
                        : SchedulingService.FREE_SESSION_TUTOR_BONUS;
                    const rollbackResult = await PointsSystem.deductPoints(session.tutorId, rollbackAmount);
                    if (!rollbackResult.success) {
                        console.error('Failed to roll back tutor reward after completion error:', rollbackResult.error);
                    }
                }

                return {
                    success: false,
                    session: null,
                    error: updateError.message || 'Failed to complete session'
                };
            }
        } catch (error) {
            return {
                success: false,
                session: null,
                error: error.message || 'Failed to complete session'
            };
        }
    }

    static async rejectSession(sessionId, tutorId) {
        try {
            const session = await Session.findById(sessionId);
            if (!session) {
                return {
                    success: false,
                    session: null,
                    error: 'Session not found'
                };
            }

            if (session.tutorId !== tutorId) {
                return {
                    success: false,
                    session: null,
                    error: 'Unauthorized - only the tutor can reject this request'
                };
            }

            if (session.status !== 'requested') {
                return {
                    success: false,
                    session: null,
                    error: 'Session cannot be rejected in current status'
                };
            }

            const updatedSession = await Session.updateStatus(sessionId, 'cancelled', {
                cancelled_by: tutorId,
                cancellation_reason: 'Tutor rejected request',
                penalty_points: 0
            });

            const pointsAmount = SchedulingService.getSessionPointAmount(session);
            if (pointsAmount > 0) {
                const refundResult = await PointsSystem.addPoints(session.tuteeId, pointsAmount);
                if (!refundResult.success) {
                    try {
                        await Session.updateStatus(sessionId, 'requested', {
                            cancelled_by: null,
                            cancellation_reason: null,
                            penalty_points: 0
                        });
                    } catch (rollbackError) {
                        console.error('Failed to roll back rejected session after refund error:', rollbackError);
                    }

                    return {
                        success: false,
                        session: null,
                        error: refundResult.error || 'Failed to refund reserved points'
                    };
                }
            }

            return {
                success: true,
                session: updatedSession ? updatedSession.toJSON() : null,
                message: pointsAmount > 0
                    ? 'Session request rejected. Reserved session points were refunded.'
                    : 'Session request rejected.',
                error: null
            };
        } catch (error) {
            return {
                success: false,
                session: null,
                error: error.message || 'Failed to reject session'
            };
        }
    }

    static async cancelSession(sessionId, userId) {
        try {
            const session = await Session.findById(sessionId);
            if (!session) {
                return {
                    success: false,
                    session: null,
                    error: 'Session not found'
                };
            }

            if (session.tutorId !== userId && session.tuteeId !== userId) {
                return {
                    success: false,
                    session: null,
                    error: 'Unauthorized'
                };
            }

            if (session.status === 'completed' || session.status === 'cancelled') {
                return {
                    success: false,
                    session: null,
                    error: 'Session is already finished'
                };
            }

            if (!SchedulingService.canCancelSession(session)) {
                return {
                    success: false,
                    session: null,
                    error: `Sessions can only be cancelled at least ${SchedulingService.MIN_CANCEL_NOTICE_HOURS} hours before the scheduled time`
                };
            }

            const pointsAmount = SchedulingService.getSessionPointAmount(session);
            const penaltyAmount = session.status === 'scheduled'
                ? SchedulingService.CANCELLATION_PENALTY
                : 0;

            let pointsRefunded = false;
            let penaltyApplied = false;

            if (pointsAmount > 0) {
                const refundResult = await PointsSystem.addPoints(session.tuteeId, pointsAmount);
                if (!refundResult.success) {
                    return {
                        success: false,
                        session: null,
                        error: refundResult.error || 'Failed to refund reserved points'
                    };
                }
                pointsRefunded = true;
            }

            if (penaltyAmount > 0) {
                const penaltyResult = await SchedulingService.applyPenalty(userId, penaltyAmount);
                if (!penaltyResult.success) {
                    if (pointsRefunded) {
                        const refundRollback = await PointsSystem.deductPoints(session.tuteeId, pointsAmount);
                        if (!refundRollback.success) {
                            console.error('Failed to roll back refunded points after penalty error:', refundRollback.error);
                        }
                    }

                    return {
                        success: false,
                        session: null,
                        error: penaltyResult.error || 'Failed to apply cancellation penalty'
                    };
                }
                penaltyApplied = true;
            }

            try {
                await Session.updateStatus(sessionId, 'cancelled', {
                    cancelled_by: userId,
                    cancellation_reason: 'User cancelled',
                    penalty_points: penaltyAmount
                });

                let cancellationMessage = 'Session cancelled successfully.';
                if (pointsAmount > 0 && penaltyAmount > 0) {
                    cancellationMessage = `Session cancelled. Reserved session points were refunded and a ${penaltyAmount} point penalty was applied.`;
                } else if (pointsAmount > 0) {
                    cancellationMessage = 'Session cancelled successfully. Reserved session points were refunded.';
                } else if (penaltyAmount > 0) {
                    cancellationMessage = `Session cancelled. A ${penaltyAmount} point penalty was applied.`;
                }

                return {
                    success: true,
                    message: cancellationMessage,
                    error: null
                };
            } catch (updateError) {
                if (pointsRefunded) {
                    const refundRollback = await PointsSystem.deductPoints(session.tuteeId, pointsAmount);
                    if (!refundRollback.success) {
                        console.error('Failed to roll back refunded points after cancellation error:', refundRollback.error);
                    }
                }

                if (penaltyApplied) {
                    const penaltyRollback = await PointsSystem.addPoints(userId, penaltyAmount);
                    if (!penaltyRollback.success) {
                        console.error('Failed to roll back penalty after cancellation error:', penaltyRollback.error);
                    }
                }

                return {
                    success: false,
                    session: null,
                    error: updateError.message || 'Failed to cancel session'
                };
            }
        } catch (error) {
            return {
                success: false,
                session: null,
                error: error.message || 'Failed to cancel session'
            };
        }
    }

    static async getUpcomingSessions(userId, limit = 10) {
        try {
            const sessions = await Session.findByUserId(userId, {
                status: 'scheduled'
            });

            const now = new Date();
            const upcoming = sessions
                .filter(session => new Date(session.scheduledTime) > now)
                .sort((a, b) => new Date(a.scheduledTime) - new Date(b.scheduledTime))
                .slice(0, limit);

            return upcoming.map(session => session.toJSON());
        } catch (error) {
            console.error('Error getting upcoming sessions:', error);
            return [];
        }
    }
}
