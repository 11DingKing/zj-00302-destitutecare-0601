const express = require('express');
const router = express.Router();
const { db } = require('../database');

const STATUS_FLOW = {
  '待审核': ['在住', '已转出'],
  '在住': ['外出就医', '已复核', '已转出'],
  '外出就医': ['在住', '已转出'],
  '已复核': ['在住', '已转出'],
  '已转出': []
};

router.get('/', (req, res) => {
  const { status, self_care_level } = req.query;
  let sql = 'SELECT * FROM elders WHERE 1=1';
  const params = [];
  
  if (status) {
    sql += ' AND status = ?';
    params.push(status);
  }
  if (self_care_level) {
    sql += ' AND self_care_level = ?';
    params.push(self_care_level);
  }
  sql += ' ORDER BY created_at DESC';
  
  const elders = db.prepare(sql).all(...params);
  
  const result = elders.map(elder => {
    let bedInfo = null;
    let caregivers = [];
    if (elder.bed_id) {
      bedInfo = db.prepare('SELECT * FROM beds WHERE id = ?').get(elder.bed_id);
    }
    const assignments = db.prepare(`
      SELECT c.* FROM caregivers c
      JOIN caregiver_assignments ca ON c.id = ca.caregiver_id
      WHERE ca.elder_id = ?
    `).all(elder.id);
    caregivers = assignments;
    return { ...elder, bed: bedInfo, caregivers };
  });
  
  res.json(result);
});

router.get('/:id', (req, res) => {
  const elder = db.prepare('SELECT * FROM elders WHERE id = ?').get(req.params.id);
  if (!elder) {
    return res.status(404).json({ error: '老人信息不存在' });
  }
  
  let bedInfo = null;
  if (elder.bed_id) {
    bedInfo = db.prepare('SELECT * FROM beds WHERE id = ?').get(elder.bed_id);
  }
  
  const caregivers = db.prepare(`
    SELECT c.* FROM caregivers c
    JOIN caregiver_assignments ca ON c.id = ca.caregiver_id
    WHERE ca.elder_id = ?
  `).all(elder.id);
  
  const reviews = db.prepare('SELECT * FROM qualification_reviews WHERE elder_id = ? ORDER BY review_date DESC').all(elder.id);
  const careRecords = db.prepare('SELECT * FROM care_records WHERE elder_id = ? ORDER BY record_date DESC LIMIT 20').all(elder.id);
  
  res.json({ ...elder, bed: bedInfo, caregivers, reviews, careRecords });
});

router.post('/', (req, res) => {
  const { name, gender, id_card, age, health_status, self_care_level } = req.body;
  
  if (!name || !gender || !id_card || !age || !self_care_level) {
    return res.status(400).json({ error: '请填写必填信息' });
  }
  
  const exists = db.prepare('SELECT id FROM elders WHERE id_card = ?').get(id_card);
  if (exists) {
    return res.status(400).json({ error: '该身份证号已存在' });
  }
  
  const stmt = db.prepare(`
    INSERT INTO elders (name, gender, id_card, age, health_status, self_care_level, status)
    VALUES (?, ?, ?, ?, ?, ?, '待审核')
  `);
  
  const result = stmt.run(name, gender, id_card, age, health_status || '', self_care_level);
  const elder = db.prepare('SELECT * FROM elders WHERE id = ?').get(result.lastInsertRowid);
  
  res.status(201).json(elder);
});

router.put('/:id', (req, res) => {
  const elder = db.prepare('SELECT * FROM elders WHERE id = ?').get(req.params.id);
  if (!elder) {
    return res.status(404).json({ error: '老人信息不存在' });
  }
  
  const { name, gender, age, health_status, self_care_level } = req.body;
  
  db.prepare(`
    UPDATE elders SET 
      name = COALESCE(?, name),
      gender = COALESCE(?, gender),
      age = COALESCE(?, age),
      health_status = COALESCE(?, health_status),
      self_care_level = COALESCE(?, self_care_level),
      updated_at = datetime('now', 'localtime')
    WHERE id = ?
  `).run(name, gender, age, health_status, self_care_level, req.params.id);
  
  const updated = db.prepare('SELECT * FROM elders WHERE id = ?').get(req.params.id);
  res.json(updated);
});

router.post('/:id/check-in', (req, res) => {
  const elder = db.prepare('SELECT * FROM elders WHERE id = ?').get(req.params.id);
  if (!elder) {
    return res.status(404).json({ error: '老人信息不存在' });
  }
  
  if (!STATUS_FLOW[elder.status].includes('在住')) {
    return res.status(400).json({ error: `当前状态「${elder.status}」无法办理入住` });
  }
  
  const { bed_id, caregiver_ids } = req.body;
  
  if (!bed_id) {
    return res.status(400).json({ error: '请分配床位' });
  }
  
  const bed = db.prepare('SELECT * FROM beds WHERE id = ?').get(bed_id);
  if (!bed || bed.status !== '空闲') {
    return res.status(400).json({ error: '床位不可用' });
  }
  
  if (bed.self_care_level && bed.self_care_level !== elder.self_care_level) {
    return res.status(400).json({ error: `床位类型「${bed.self_care_level}」与老人自理等级不匹配` });
  }
  
  const tx = db.transaction(() => {
    db.prepare('UPDATE beds SET status = ? WHERE id = ?').run('已分配', bed_id);
    db.prepare(`
      UPDATE elders SET status = ?, bed_id = ?, check_in_date = date('now', 'localtime'), updated_at = datetime('now', 'localtime')
      WHERE id = ?
    `).run('在住', bed_id, req.params.id);
    
    if (caregiver_ids && caregiver_ids.length > 0) {
      const assignStmt = db.prepare('INSERT OR IGNORE INTO caregiver_assignments (caregiver_id, elder_id) VALUES (?, ?)');
      caregiver_ids.forEach(cid => assignStmt.run(cid, req.params.id));
    }
  });
  
  tx();
  
  const updated = db.prepare('SELECT * FROM elders WHERE id = ?').get(req.params.id);
  res.json({ message: '入住办理成功', elder: updated });
});

router.post('/:id/change-status', (req, res) => {
  const elder = db.prepare('SELECT * FROM elders WHERE id = ?').get(req.params.id);
  if (!elder) {
    return res.status(404).json({ error: '老人信息不存在' });
  }
  
  const { new_status, reason } = req.body;
  
  if (!STATUS_FLOW[elder.status].includes(new_status)) {
    return res.status(400).json({ error: `无法从「${elder.status}」流转到「${new_status}」` });
  }
  
  const tx = db.transaction(() => {
    if (new_status === '已转出') {
      if (elder.bed_id) {
        db.prepare('UPDATE beds SET status = ? WHERE id = ?').run('空闲', elder.bed_id);
      }
      db.prepare('DELETE FROM caregiver_assignments WHERE elder_id = ?').run(req.params.id);
      db.prepare(`
        UPDATE elders SET status = ?, bed_id = NULL, transfer_reason = ?, updated_at = datetime('now', 'localtime')
        WHERE id = ?
      `).run(new_status, reason || '', req.params.id);
    } else {
      db.prepare(`
        UPDATE elders SET status = ?, updated_at = datetime('now', 'localtime')
        WHERE id = ?
      `).run(new_status, req.params.id);
    }
  });
  
  tx();
  
  const updated = db.prepare('SELECT * FROM elders WHERE id = ?').get(req.params.id);
  res.json({ message: '状态更新成功', elder: updated });
});

router.delete('/:id', (req, res) => {
  const elder = db.prepare('SELECT * FROM elders WHERE id = ?').get(req.params.id);
  if (!elder) {
    return res.status(404).json({ error: '老人信息不存在' });
  }
  
  const tx = db.transaction(() => {
    if (elder.bed_id) {
      db.prepare('UPDATE beds SET status = ? WHERE id = ?').run('空闲', elder.bed_id);
    }
    db.prepare('DELETE FROM caregiver_assignments WHERE elder_id = ?').run(req.params.id);
    db.prepare('DELETE FROM care_records WHERE elder_id = ?').run(req.params.id);
    db.prepare('DELETE FROM qualification_reviews WHERE elder_id = ?').run(req.params.id);
    db.prepare('DELETE FROM elders WHERE id = ?').run(req.params.id);
  });
  
  tx();
  
  res.json({ message: '删除成功' });
});

module.exports = router;
