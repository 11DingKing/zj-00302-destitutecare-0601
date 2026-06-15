const express = require('express');
const router = express.Router();
const { db } = require('../database');

const CARE_RATIO = {
  '自理': 12,
  '半失能': 6,
  '失能': 3
};

router.get('/overview', (req, res) => {
  const totalElders = db.prepare("SELECT COUNT(*) as count FROM elders WHERE status != '已转出'").get().count;
  const inHouse = db.prepare("SELECT COUNT(*) as count FROM elders WHERE status = '在住'").get().count;
  const pending = db.prepare("SELECT COUNT(*) as count FROM elders WHERE status = '待审核'").get().count;
  const medical = db.prepare("SELECT COUNT(*) as count FROM elders WHERE status = '外出就医'").get().count;
  const reviewed = db.prepare("SELECT COUNT(*) as count FROM elders WHERE status = '已复核'").get().count;
  const transferred = db.prepare("SELECT COUNT(*) as count FROM elders WHERE status = '已转出'").get().count;
  
  const totalCaregivers = db.prepare("SELECT COUNT(*) as count FROM caregivers WHERE status = '在岗'").get().count;
  const totalBeds = db.prepare('SELECT COUNT(*) as count FROM beds').get().count;
  const usedBeds = db.prepare("SELECT COUNT(*) as count FROM beds WHERE status = '已分配'").get().count;
  
  const abnormalToday = db.prepare(`
    SELECT COUNT(*) as count FROM care_records 
    WHERE is_abnormal = 1 AND record_date = date('now', 'localtime')
  `).get().count;
  
  res.json({
    elders: {
      total: totalElders,
      in_house: inHouse,
      pending,
      medical,
      reviewed,
      transferred
    },
    caregivers: {
      total: totalCaregivers
    },
    beds: {
      total: totalBeds,
      used: usedBeds,
      available: totalBeds - usedBeds,
      occupancy_rate: totalBeds > 0 ? ((usedBeds / totalBeds) * 100).toFixed(1) + '%' : '0%'
    },
    abnormal_today: abnormalToday
  });
});

router.get('/by-self-care-level', (req, res) => {
  const levels = ['自理', '半失能', '失能'];
  const result = {};
  
  levels.forEach(level => {
    const inHouse = db.prepare("SELECT COUNT(*) as count FROM elders WHERE self_care_level = ? AND status = '在住'").get(level).count;
    const pending = db.prepare("SELECT COUNT(*) as count FROM elders WHERE self_care_level = ? AND status = '待审核'").get(level).count;
    const total = db.prepare("SELECT COUNT(*) as count FROM elders WHERE self_care_level = ? AND status != '已转出'").get(level).count;
    result[level] = { in_house: inHouse, pending, total };
  });
  
  res.json(result);
});

router.get('/care-ratio', (req, res) => {
  const levels = ['自理', '半失能', '失能'];
  const result = {};
  
  levels.forEach(level => {
    const elderCount = db.prepare("SELECT COUNT(*) as count FROM elders WHERE self_care_level = ? AND status IN ('在住', '外出就医', '已复核')").get(level).count;
    const caregiverCount = db.prepare("SELECT COUNT(DISTINCT c.id) as count FROM caregivers c WHERE c.care_level = ? AND c.status = '在岗'").get(level).count;
    
    const standardRatio = CARE_RATIO[level];
    const requiredCaregivers = Math.ceil(elderCount / standardRatio);
    const actualRatio = caregiverCount > 0 ? (elderCount / caregiverCount).toFixed(1) : '-';
    const isCompliant = caregiverCount >= requiredCaregivers;
    const complianceRate = requiredCaregivers > 0 ? ((caregiverCount / requiredCaregivers) * 100).toFixed(1) + '%' : (elderCount === 0 ? '100%' : '0%');
    
    result[level] = {
      elder_count: elderCount,
      caregiver_count: caregiverCount,
      standard_ratio: `1:${standardRatio}`,
      actual_ratio: actualRatio !== '-' ? `1:${actualRatio}` : '-',
      required_caregivers: requiredCaregivers,
      is_compliant: isCompliant,
      compliance_rate: complianceRate
    };
  });
  
  const overallElderCount = db.prepare("SELECT COUNT(*) as count FROM elders WHERE status IN ('在住', '外出就医', '已复核')").get().count;
  let overallRequired = 0;
  let overallActual = 0;
  levels.forEach(level => {
    const levelData = result[level];
    overallRequired += levelData.required_caregivers;
    overallActual += levelData.caregiver_count;
  });
  const overallCompliance = overallRequired > 0 ? ((overallActual / overallRequired) * 100).toFixed(1) + '%' : '100%';
  
  res.json({
    by_level: result,
    overall: {
      elder_count: overallElderCount,
      caregiver_count: overallActual,
      required_caregivers: overallRequired,
      compliance_rate: overallCompliance
    }
  });
});

router.get('/review-completion', (req, res) => {
  const thisYear = new Date().getFullYear();
  const startDate = `${thisYear}-01-01`;
  const endDate = `${thisYear}-12-31`;
  
  const totalElders = db.prepare("SELECT COUNT(*) as count FROM elders WHERE status IN ('在住', '外出就医', '已复核')").get().count;
  
  const reviewedThisYear = db.prepare(`
    SELECT COUNT(DISTINCT elder_id) as count 
    FROM qualification_reviews 
    WHERE review_date BETWEEN ? AND ? AND result = '符合'
  `).get(startDate, endDate).count;
  
  const pendingReview = db.prepare(`
    SELECT COUNT(*) as count FROM elders e
    LEFT JOIN qualification_reviews qr ON e.id = qr.elder_id
    WHERE e.status IN ('在住', '已复核', '外出就医')
    GROUP BY e.id
    HAVING (MAX(qr.next_review_date) IS NULL OR MAX(qr.next_review_date) <= date('now', 'localtime'))
  `).all().length;
  
  const totalReviews = db.prepare(`SELECT COUNT(*) as count FROM qualification_reviews WHERE review_date BETWEEN ? AND ?`).get(startDate, endDate).count;
  const passedReviews = db.prepare(`SELECT COUNT(*) as count FROM qualification_reviews WHERE review_date BETWEEN ? AND ? AND result = '符合'`).get(startDate, endDate).count;
  const failedReviews = db.prepare(`SELECT COUNT(*) as count FROM qualification_reviews WHERE review_date BETWEEN ? AND ? AND result = '不符合'`).get(startDate, endDate).count;
  
  res.json({
    year: thisYear,
    total_elders: totalElders,
    reviewed_count: reviewedThisYear,
    pending_review: pendingReview,
    completion_rate: totalElders > 0 ? ((reviewedThisYear / totalElders) * 100).toFixed(1) + '%' : '100%',
    total_reviews: totalReviews,
    passed_reviews: passedReviews,
    failed_reviews: failedReviews,
    pass_rate: totalReviews > 0 ? ((passedReviews / totalReviews) * 100).toFixed(1) + '%' : '0%'
  });
});

router.get('/status-distribution', (req, res) => {
  const statuses = ['待审核', '在住', '外出就医', '已复核', '已转出'];
  const result = {};
  
  statuses.forEach(status => {
    result[status] = db.prepare('SELECT COUNT(*) as count FROM elders WHERE status = ?').get(status).count;
  });
  
  res.json(result);
});

module.exports = router;
