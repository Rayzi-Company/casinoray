const express = require('express');
const db = require('../database/db');
const { authMiddleware, adminMiddleware } = require('../middleware/auth');

const router = express.Router();

// Все роуты требуют админских прав
router.use(authMiddleware, adminMiddleware);

// Получить статистику
router.get('/stats', async (req, res) => {
    try {
        // Общая статистика
        const [totalUsers] = await db.query(
            'SELECT COUNT(*) as count FROM users WHERE role = "user"'
        );
        
        const [totalBalance] = await db.query(
            'SELECT SUM(balance) as total FROM users'
        );
        
        const [todayProfit] = await db.query(`
            SELECT SUM(CASE WHEN type = 'game_bet' THEN amount ELSE 0 END) as total_bets,
                   SUM(CASE WHEN type = 'game_win' THEN amount ELSE 0 END) as total_wins
            FROM transactions 
            WHERE DATE(created_at) = CURDATE()
        `);
        
        const [activeGames] = await db.query(`
            SELECT COUNT(*) as count 
            FROM game_history 
            WHERE created_at > DATE_SUB(NOW(), INTERVAL 1 HOUR)
        `);

        const profit = (todayProfit[0].total_bets || 0) - (todayProfit[0].total_wins || 0);

        res.json({
            totalUsers: totalUsers[0].count,
            totalBalance: totalBalance[0].total || 0,
            todayProfit: profit,
            activeGames: activeGames[0].count,
            totalBets: todayProfit[0].total_bets || 0,
            totalWins: todayProfit[0].total_wins || 0
        });

    } catch (error) {
        console.error('Admin stats error:', error);
        res.status(500).json({ 
            error: 'Ошибка получения статистики' 
        });
    }
});

// Поиск пользователей
router.get('/users/search', async (req, res) => {
    try {
        const { query } = req.query;
        
        if (!query || query.length < 2) {
            return res.json({ users: [] });
        }

        const [users] = await db.query(
            `SELECT id, username, email, balance, role, 
                    registered_at, last_login, is_banned 
             FROM users 
             WHERE username LIKE ? OR email LIKE ? OR id = ?
             LIMIT 50`,
            [`%${query}%`, `%${query}%`, isNaN(query) ? -1 : parseInt(query)]
        );

        res.json({ users });

    } catch (error) {
        console.error('User search error:', error);
        res.status(500).json({ 
            error: 'Ошибка поиска пользователей' 
        });
    }
});

// Получить информацию о пользователе
router.get('/users/:id', async (req, res) => {
    try {
        const userId = req.params.id;

        const [users] = await db.query(
            `SELECT id, username, email, balance, role, 
                    registered_at, last_login, is_banned, ban_reason,
                    total_deposited, total_won
             FROM users WHERE id = ?`,
            [userId]
        );

        if (users.length === 0) {
            return res.status(404).json({ 
                error: 'Пользователь не найден' 
            });
        }

        // Получаем историю транзакций
        const [transactions] = await db.query(
            `SELECT type, amount, description, created_at 
             FROM transactions 
             WHERE user_id = ? 
             ORDER BY created_at DESC 
             LIMIT 20`,
            [userId]
        );

        // Получаем историю игр
        const [gameHistory] = await db.query(
            `SELECT game_type, bet_amount, win_amount, result, created_at 
             FROM game_history 
             WHERE user_id = ? 
             ORDER BY created_at DESC 
             LIMIT 10`,
            [userId]
        );

        res.json({
            success: true,
            user: users[0],
            transactions,
            gameHistory
        });

    } catch (error) {
        console.error('Get user error:', error);
        res.status(500).json({ 
            error: 'Ошибка получения информации о пользователе' 
        });
    }
});

// Выдать баланс пользователю
router.post('/users/add-money', async (req, res) => {
    try {
        const { userId, amount, reason } = req.body;
        const adminId = req.user.id;

        if (!userId || !amount || amount <= 0) {
            return res.status(400).json({ 
                error: 'Неверные параметры' 
            });
        }

        // Проверяем существование пользователя
        const [users] = await db.query(
            'SELECT id, username, balance FROM users WHERE id = ?',
            [userId]
        );

        if (users.length === 0) {
            return res.status(404).json({ 
                error: 'Пользователь не найден' 
            });
        }

        const user = users[0];
        const newBalance = parseFloat(user.balance) + parseFloat(amount);

        // Обновляем баланс
        await db.query(
            'UPDATE users SET balance = ? WHERE id = ?',
            [newBalance, userId]
        );

        // Записываем транзакцию
        await db.query(
            `INSERT INTO transactions 
            (user_id, type, amount, balance_before, balance_after, 
             admin_id, status, description) 
            VALUES (?, 'admin_add', ?, ?, ?, ?, 'completed', ?)`,
            [
                userId,
                amount,
                user.balance,
                newBalance,
                adminId,
                reason || 'Админское пополнение баланса'
            ]
        );

        // Логируем действие
        await db.query(
            `INSERT INTO admin_logs 
            (admin_id, action, target_id, details, ip_address) 
            VALUES (?, 'add_money', ?, ?, ?)`,
            [
                adminId,
                userId,
                `Выдано $${amount} пользователю ${user.username}. Причина: ${reason || 'нет'}`,
                req.ip
            ]
        );

        res.json({
            success: true,
            message: `✅ Выдано $${amount} пользователю ${user.username}`,
            oldBalance: user.balance,
            newBalance,
            userId
        });

    } catch (error) {
        console.error('Add money error:', error);
        res.status(500).json({ 
            error: 'Ошибка при выдаче баланса' 
        });
    }
});

// Забрать баланс у пользователя
router.post('/users/remove-money', async (req, res) => {
    try {
        const { userId, amount, reason } = req.body;
        const adminId = req.user.id;

        if (!userId || !amount || amount <= 0) {
            return res.status(400).json({ 
                error: 'Неверные параметры' 
            });
        }

        // Проверяем существование пользователя
        const [users] = await db.query(
            'SELECT id, username, balance FROM users WHERE id = ?',
            [userId]
        );

        if (users.length === 0) {
            return res.status(404).json({ 
                error: 'Пользователь не найден' 
            });
        }

        const user = users[0];

        if (user.balance < amount) {
            return res.status(400).json({ 
                error: 'Недостаточно средств у пользователя' 
            });
        }

        const newBalance = parseFloat(user.balance) - parseFloat(amount);

        // Обновляем баланс
        await db.query(
            'UPDATE users SET balance = ? WHERE id = ?',
            [newBalance, userId]
        );

        // Записываем транзакцию
        await db.query(
            `INSERT INTO transactions 
            (user_id, type, amount, balance_before, balance_after, 
             admin_id, status, description) 
            VALUES (?, 'admin_remove', ?, ?, ?, ?, 'completed', ?)`,
            [
                userId,
                amount,
                user.balance,
                newBalance,
                adminId,
                reason || 'Списание баланса администратором'
            ]
        );

        // Логируем действие
        await db.query(
            `INSERT INTO admin_logs 
            (admin_id, action, target_id, details, ip_address) 
            VALUES (?, 'remove_money', ?, ?, ?)`,
            [
                adminId,
                userId,
                `Списано $${amount} у пользователя ${user.username}. Причина: ${reason || 'нет'}`,
                req.ip
            ]
        );

        res.json({
            success: true,
            message: `✅ Списано $${amount} у пользователя ${user.username}`,
            oldBalance: user.balance,
            newBalance,
            userId
        });

    } catch (error) {
        console.error('Remove money error:', error);
        res.status(500).json({ 
            error: 'Ошибка при списании баланса' 
        });
    }
});

// Бан пользователя
router.post('/users/ban', async (req, res) => {
    try {
        const { userId, reason } = req.body;
        const adminId = req.user.id;

        if (!userId) {
            return res.status(400).json({ 
                error: 'Не указан ID пользователя' 
            });
        }

        // Проверяем существование пользователя
        const [users] = await db.query(
            'SELECT id, username FROM users WHERE id = ?',
            [userId]
        );

        if (users.length === 0) {
            return res.status(404).json({ 
                error: 'Пользователь не найден' 
            });
        }

        const user = users[0];

        // Баним пользователя
        await db.query(
            'UPDATE users SET is_banned = TRUE, ban_reason = ? WHERE id = ?',
            [reason || 'Нарушение правил', userId]
        );

        // Логируем действие
        await db.query(
            `INSERT INTO admin_logs 
            (admin_id, action, target_id, details, ip_address) 
            VALUES (?, 'ban_user', ?, ?, ?)`,
            [
                adminId,
                userId,
                `Забанен пользователь ${user.username}. Причина: ${reason || 'нет'}`,
                req.ip
            ]
        );

        res.json({
            success: true,
            message: `✅ Пользователь ${user.username} забанен`,
            userId,
            reason: reason || 'Нарушение правил'
        });

    } catch (error) {
        console.error('Ban user error:', error);
        res.status(500).json({ 
            error: 'Ошибка при бане пользователя' 
        });
    }
});

// Разбан пользователя
router.post('/users/unban', async (req, res) => {
    try {
        const { userId } = req.body;
        const adminId = req.user.id;

        if (!userId) {
            return res.status(400).json({ 
                error: 'Не указан ID пользователя' 
            });
        }

        // Проверяем существование пользователя
        const [users] = await db.query(
            'SELECT id, username FROM users WHERE id = ?',
            [userId]
        );

        if (users.length === 0) {
            return res.status(404).json({ 
                error: 'Пользователь не найден' 
            });
        }

        const user = users[0];

        // Разбаниваем пользователя
        await db.query(
            'UPDATE users SET is_banned = FALSE, ban_reason = NULL WHERE id = ?',
            [userId]
        );

        // Логируем действие
        await db.query(
            `INSERT INTO admin_logs 
            (admin_id, action, target_id, details, ip_address) 
            VALUES (?, 'unban_user', ?, ?, ?)`,
            [
                adminId,
                userId,
                `Разбанен пользователь ${user.username}`,
                req.ip
            ]
        );

        res.json({
            success: true,
            message: `✅ Пользователь ${user.username} разбанен`,
            userId
        });

    } catch (error) {
        console.error('Unban user error:', error);
        res.status(500).json({ 
            error: 'Ошибка при разбане пользователя' 
        });
    }
});

// Получить лог транзакций
router.get('/transactions', async (req, res) => {
    try {
        const { from, to, userId, type, limit = 100 } = req.query;

        let sql = `
            SELECT t.*, u.username 
            FROM transactions t
            LEFT JOIN users u ON t.user_id = u.id
            WHERE 1=1
        `;
        
        const params = [];

        if (from) {
            sql += ' AND DATE(t.created_at) >= ?';
            params.push(from);
        }

        if (to) {
            sql += ' AND DATE(t.created_at) <= ?';
            params.push(to);
        }

        if (userId) {
            sql += ' AND t.user_id = ?';
            params.push(userId);
        }

        if (type) {
            sql += ' AND t.type = ?';
            params.push(type);
        }

        sql += ' ORDER BY t.created_at DESC LIMIT ?';
        params.push(parseInt(limit));

        const [transactions] = await db.query(sql, params);

        res.json({
            success: true,
            transactions,
            total: transactions.length
        });

    } catch (error) {
        console.error('Get transactions error:', error);
        res.status(500).json({ 
            error: 'Ошибка получения транзакций' 
        });
    }
});

// Получить логи админов
router.get('/logs', async (req, res) => {
    try {
        const { adminId, action, limit = 50 } = req.query;

        let sql = `
            SELECT al.*, u.username as admin_name 
            FROM admin_logs al
            LEFT JOIN users u ON al.admin_id = u.id
            WHERE 1=1
        `;
        
        const params = [];

        if (adminId) {
            sql += ' AND al.admin_id = ?';
            params.push(adminId);
        }

        if (action) {
            sql += ' AND al.action = ?';
            params.push(action);
        }

        sql += ' ORDER BY al.created_at DESC LIMIT ?';
        params.push(parseInt(limit));

        const [logs] = await db.query(sql, params);

        res.json({
            success: true,
            logs,
            total: logs.length
        });

    } catch (error) {
        console.error('Get admin logs error:', error);
        res.status(500).json({ 
            error: 'Ошибка получения логов' 
        });
    }
});

// Управление играми (вкл/выкл)
router.post('/games/toggle', async (req, res) => {
    try {
        const { gameId, enabled } = req.body;
        const adminId = req.user.id;

        // Здесь должна быть логика управления играми
        // В реальном проекте это хранилось бы в БД

        await db.query(
            `INSERT INTO admin_logs 
            (admin_id, action, details, ip_address) 
            VALUES (?, 'toggle_game', ?, ?)`,
            [
                adminId,
                `Игра ${gameId} ${enabled ? 'включена' : 'выключена'}`,
                req.ip
            ]
        );

        res.json({
            success: true,
            message: `Игра ${gameId} ${enabled ? 'включена' : 'выключена'}`
        });

    } catch (error) {
        console.error('Toggle game error:', error);
        res.status(500).json({ 
            error: 'Ошибка управления игрой' 
        });
    }
});

module.exports = router;